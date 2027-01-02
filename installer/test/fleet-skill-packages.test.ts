// Map demo d6, "Fleet skills register on a factory" (#180): every fleet skill is a factory skill package, packs, and
// registers in the factory's skill catalog; the test factory refuses to adopt a skill that is not registered.
import { describe, test } from 'node:test';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { buildDefinition, INTENT_MAP_SKILL, REPO_ROOT } from '../src/definition.ts';
import { fleetSkillPackage, packSkillDir, readManifest, skillDir, skillPackageIssues } from '../src/skill-package.ts';
import { GCP_THANOS_SKILL } from '../src/cloud.ts';
import { requestBody } from '../src/factory.ts';
import { applyFleet } from '../src/apply.ts';
import { withFactory } from './helpers.ts';

const BOARD_OPS = readManifest(skillDir('board-ops')).version!;

/** The fleet skills the six agents adopt (Thanos's cloud-deploy on GCP included), without the vendored intent map skill. */
const FLEET_SKILLS = ['board-ops', 'flow-ops', 'plan-ops', 'epic-map', 'onboard-product', 'review', 'tally', 'qa', 'qa-browser', 'qa-load', 'aws-deploy', GCP_THANOS_SKILL, 'stories', 'triage', 'rules', 'self-check'];

const definition = buildDefinition({ commit: 'abcdef1' });

test('the definition names only skills the fleet ships as packages', () => {
  const named = new Set(definition.roles.flatMap((r) => r.skills.map((s) => s.id)));
  for (const id of named) assert.ok(id === INTENT_MAP_SKILL.id || FLEET_SKILLS.includes(id), `${id} has a package`);
});

const FACTORY_CHECK = join(REPO_ROOT, 'installer', 'test', 'fixtures', 'factory-skill-check.py');

/** What the factory says against a skill's code, in its own words. It reads the code and runs none of it. */
function factoryCheck(dir: string): string[] {
  const run = 'import base64,json,runpy,sys; f=runpy.run_path(sys.argv[1]); m=f["load_yaml"](open(sys.argv[2]+"/skill.yaml",encoding="utf-8").read()); '
    + 'sys.argv=[sys.argv[1],"--dir",sys.argv[2],"--manifest-b64",base64.b64encode(json.dumps(m).encode()).decode()]; f["main"]()';
  const out = execFileSync('python3', ['-B', '-c', run, FACTORY_CHECK, dir], { encoding: 'utf8' });
  const line = out.split('\n').find((l) => l.startsWith('SKILL_CHECK_RESULT='));
  assert.ok(line, out);
  const result = JSON.parse(line.slice('SKILL_CHECK_RESULT='.length)) as { passed: boolean; failures: string[] };
  assert.equal(result.passed, result.failures.length === 0);
  return result.failures;
}

const toolProblems = (dir: string): string[] =>
  execFileSync('python3', ['-B', join(REPO_ROOT, 'installer', 'test', 'fixtures', 'tool-parameters.py'), dir], { encoding: 'utf8' }).split('\n').filter(Boolean);

test('a tool parameter with several types, with none, or with an unknown word is found', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tools-skill-'));
  try {
    writeFileSync(join(dir, 'skill.yaml'), 'entry: odd.py\n');
    writeFileSync(join(dir, 'odd.py'), 'def tools():\n    return [{"name": "t", "parameters": {"type": "object", "properties": {"a": {"type": ["integer", "string"]}, "b": {"enum": ["x"]}, "c": {"type": "object", "additionalProperties": False}}}}]\n');
    assert.deepEqual(toolProblems(dir), ["t.a: type is ['integer', 'string']", 't.b: type is None', 't.b: only a string has an enum, of texts that are not empty', 't.c: additionalProperties']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the factory check refuses a skill with a web address in its code, so the tests below can fail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'address-skill-'));
  try {
    cpSync(skillDir('tally'), dir, { recursive: true });
    writeFileSync(join(dir, 'more.py'), 'PAGE = "https://github.com/example"\n');
    assert.deepEqual(factoryCheck(dir), ['hosts: more.py:1 hard-codes github.com']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const id of FLEET_SKILLS) {
  test(`${id}: skills/${id} passes the factory package check, and its fleet description is kept in fleet-skill.yaml`, () => {
    const dir = skillDir(id);
    assert.deepEqual(skillPackageIssues(dir), []);
    const manifest = readManifest(dir);
    assert.equal(manifest.id, id);
    const spec = readFileSync(join(dir, 'fleet-skill.yaml'), 'utf8');
    assert.match(spec, new RegExp(`^id: ${id}$`, 'm'));
    assert.match(spec, new RegExp(`^version: ${manifest.version!.replace(/\./g, '\\.')}$`, 'm'));
    // The package holds the manifest, the fleet description, the Python entry and the tests.
    const pkg = packSkillDir(dir);
    const tar = gunzipSync(pkg).toString('latin1');
    for (const f of ['skill.yaml', 'fleet-skill.yaml', `${id.replace(/-/g, '_')}.py`, `tests/test_${id.replace(/-/g, '_')}.py`]) assert.ok(tar.includes(f), `${id} package holds ${f}`);
    // Packing is deterministic: the same folder gives the same bytes.
    assert.deepEqual(packSkillDir(dir), pkg);
  });

  test(`${id}: the factory's own check of a skill's code finds nothing (no fixed web address, secret or cloud SDK)`, () => {
    assert.deepEqual(factoryCheck(skillDir(id)), []);
  });

  test(`${id}: every model takes the parameters of its tools`, () => {
    assert.deepEqual(toolProblems(skillDir(id)), []);
  });
}

/** The tests call only servers of their own, without TLS. Python reads every root certificate for each call all the same, which is half of the time. */
const NO_CERTIFICATES = { SSL_CERT_FILE: '/dev/null', SSL_CERT_DIR: '/dev/null' };

// Most of this file's time is here, in Python and not in this program, so several packages run side by side.
describe('each package\'s own tests', { concurrency: 4 }, () => {
  // The longest first, so that none of them is left over at the end.
  for (const id of ['review', GCP_THANOS_SKILL, 'aws-deploy', 'self-check', ...FLEET_SKILLS].filter((x, n, all) => all.indexOf(x) === n)) {
    test(`${id}: the package's own tests pass (python -m unittest discover, as the factory's skill check runs them)`, async () => {
      // On the unpacked package alone: a test that reads a file of this repo passes here and is refused by the factory.
      const alone = mkdtempSync(join(tmpdir(), `package-${id}-`));
      try {
        execFileSync('tar', ['-xzf', '-', '-C', alone], { input: packSkillDir(skillDir(id)) });
        const manifest = execFileSync('find', [alone, '-name', 'skill.yaml', '-not', '-path', '*/tests/*'], { encoding: 'utf8' }).trim();
        // Rejects with what the tests printed when one fails.
        await promisify(execFile)('python3', ['-B', '-m', 'unittest', 'discover'], { cwd: dirname(manifest), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...NO_CERTIFICATES } });
      } finally { rmSync(alone, { recursive: true, force: true }); }
    });
  }
});

test('the old fleet skill.yaml is refused for the reasons the factory gives (#180)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'old-skill-'));
  try {
    copyFileSync(join(skillDir('board-ops'), 'fleet-skill.yaml'), join(dir, 'skill.yaml'));
    const issues = skillPackageIssues(dir);
    assert.ok(issues.includes("manifest.(root): Unrecognized key 'summary'"), issues.join('\n'));
    assert.ok(issues.includes('package must contain tests outside vendor/ (A1, A2)'), issues.join('\n'));
    assert.ok(issues.includes('skill package skill.yaml must declare spec: 1 (A22)'), issues.join('\n'));
    assert.throws(() => packSkillDir(dir), /is not a factory skill package/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('intent-map: skills/intent-map is the unchanged intent-map repository, and its package (scripts/pack-intent-map.mjs) passes the check', async () => {
  assert.deepEqual(skillPackageIssues(skillDir(INTENT_MAP_SKILL.id)), ['package must contain a skill.yaml at root (A1, A19)']);
  const packer = await import(pathToFileURL(join(REPO_ROOT, 'scripts', 'pack-intent-map.mjs')).href) as { packDir(outDir: string): string };
  const work = mkdtempSync(join(tmpdir(), 'intent-map-pkg-'));
  try {
    const dir = packer.packDir(join(work, 'intent-map'));
    assert.deepEqual(skillPackageIssues(dir), []);
    assert.equal(readManifest(dir).id, 'intent-map');
    assert.deepEqual(toolProblems(dir), []);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('each package registers in the test factory\'s skill catalog, a second registration is refused as already registered, and adoption then works', async () => {
  await withFactory({ realSkillShapes: true }, async (f) => {
    const send = async (method: string, path: string, body?: unknown) => {
      const sent = requestBody(body);
      const res = await fetch(`${f.url}${path}`, { method, headers: { authorization: 'Bearer test-token', ...sent.headers }, body: sent.body });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };
    for (const id of FLEET_SKILLS) {
      const { version } = readManifest(skillDir(id));
      const pkg = fleetSkillPackage({ id, version: version! });
      assert.ok(pkg, `${id} has a package`);
      assert.equal((await send('GET', `/api/v1/skills/${id}/versions/${version}`)).status, 404);
      assert.equal((await send('POST', '/api/v1/registry/skills', pkg)).status, 201, id);
      assert.equal((await send('GET', `/api/v1/skills/${id}/versions/${version}`)).status, 200, id);
      const again = await send('POST', '/api/v1/registry/skills', pkg);
      assert.equal(again.status, 422);
      assert.match(String((again.body.reasons as string[])[0]), /already registered/);
    }
    assert.deepEqual(f.skillUploads.map((u) => u.id), FLEET_SKILLS);
  });
});

test('the test factory refuses to adopt a skill that is not in its catalog, and one not yet approved, like the real factory', async () => {
  await withFactory({ realSkillShapes: true, approveOnRegister: false }, async (f) => {
    f.agents.set('acme-cody', { id: 'acme-cody', policy: {}, models: { models: [] }, skills: [], credentials: [] });
    const adopt = async () => {
      const res = await fetch(`${f.url}/api/v1/agents/acme-cody/skills`, {
        method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' }, body: JSON.stringify({ skillId: 'board-ops', version: BOARD_OPS }),
      });
      return { status: res.status, body: await res.json() as { error?: string } };
    };
    const unregistered = await adopt();
    assert.equal(unregistered.status, 404);
    assert.equal(unregistered.body.error, 'not_found');
    const pkg = fleetSkillPackage({ id: 'board-ops', version: BOARD_OPS })!;
    const reg = await fetch(`${f.url}/api/v1/registry/skills`, { method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/gzip' }, body: new Uint8Array(pkg) });
    assert.equal(reg.status, 201);
    const pending = await adopt();
    assert.equal(pending.status, 409);
    assert.equal(pending.body.error, 'skill_not_approved');
    assert.deepEqual(f.agents.get('acme-cody')!.skills, []);
  });
});

test('a fleet skill folder that is not a valid package gets no package, and the install fails as a fleet defect instead of sending it', async () => {
  const work = mkdtempSync(join(tmpdir(), 'no-tests-'));
  try {
    cpSync(skillDir('board-ops'), join(work, 'skills', 'board-ops'), { recursive: true });
    rmSync(join(work, 'skills', 'board-ops', 'tests'), { recursive: true });
    assert.equal(fleetSkillPackage({ id: 'board-ops', version: BOARD_OPS }, {}, work), undefined);
    assert.ok(fleetSkillPackage({ id: 'board-ops', version: BOARD_OPS }));
    assert.equal(fleetSkillPackage({ id: 'board-ops', version: '9.9.9' }), undefined);
    const sent: string[] = [];
    const transport = { request: async (method: string, path: string) => { sent.push(`${method} ${path}`); return { status: 404, body: { error: 'not_found' } }; } };
    const result = await applyFleet({
      plan: {
        version: 1, company: 'acme', factory: 'http://127.0.0.1', definition: { version: '0.1.0', commit: 'abcdef1' }, actor: 'user:admin',
        items: [], checks: [], humanSteps: [], secretRefs: [], approvals: [], nextApplied: { agents: {} },
        writes: [{ kind: 'skill-register', id: `board-ops@${BOARD_OPS}`, skill: { id: 'board-ops', version: BOARD_OPS } }],
        summary: { creates: 0, updates: 0, humanSteps: 0, blocked: false },
      },
      transport,
      skillPackage: (skill) => fleetSkillPackage(skill, {}, work),
    });
    assert.equal(result.status, 'failed');
    assert.match(result.reason!, /fleet defect/);
    assert.ok(!sent.some((r) => r.startsWith('POST')), 'nothing was sent');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('review: the jurors hear of everything the deploy needs, as the definition of done lists it', () => {
  const done = readFileSync(join(REPO_ROOT, 'process', 'definition-of-done.md'), 'utf8').split('What a product that deploys looks like')[1]!.split('\n## ')[0]!;
  const jurors = readFileSync(join(skillDir('review'), 'jurors.py'), 'utf8').split('DEPLOYS = """')[1]!.split('"""')[0]!;
  const named = [...new Set([...done.matchAll(/`([^`]+)`/g)].map((m) => m[1]!).filter((n) => /^(?:Dockerfile|GET \/\S+|[A-Z]+_[A-Z]+|0\.0\.0\.0)$/.test(n)))];
  assert.ok(named.length >= 8, named.join(', '));
  assert.deepEqual(named.filter((n) => !jurors.includes(n)), []);
});
