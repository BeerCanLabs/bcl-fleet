import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDefinition, DEFINITION_VERSION, loadPublishedDefinition, REPO_ROOT, INTENT_MAP_SKILL } from '../src/definition.ts';
import { installFleet } from '../../fleet/install.ts';
import { FakeFactory } from './fake-factory.ts';
import { tempHome } from './helpers.ts';

test('the definition gives Archie the intent-map skill, and Flo keeps epic-map (and onboard-product); both have triage', () => {
  for (const def of [buildDefinition({ version: '0.1.0', commit: 'abcdef1' }), loadPublishedDefinition()]) {
    const archie = def.roles.find((r) => r.role === 'archie')!;
    assert.deepEqual(archie.skills, [{ id: 'intent-map', version: '3.0.0' }, { id: 'plan-ops', version: '0.2.0', addon: 'fleet' }, { id: 'triage', version: '0.4.2', addon: 'fleet' }, { id: 'rules', version: '0.4.2' }]);
    assert.match(archie.soul, /intent map skill/);
    const flow = def.roles.find((r) => r.role === 'flow')!;
    assert.deepEqual(flow.skills.map((s) => s.id), ['board-ops', 'flow-ops', 'epic-map', 'onboard-product', 'stories', 'triage', 'rules']);
  }
});

test('the intent-map skill version matches the vendored copy from BeerCanLabs/intent-map at 1525ddb', () => {
  const source = readFileSync(join(REPO_ROOT, 'skills', 'intent-map', 'SOURCE.md'), 'utf8');
  assert.match(source, new RegExp(INTENT_MAP_SKILL.commit));
  assert.equal(INTENT_MAP_SKILL.version, '3.0.0');
  const skill = readFileSync(join(REPO_ROOT, 'skills', 'intent-map', 'SKILL.md'), 'utf8');
  assert.match(skill, /^name: intent-map$/m);
  // The vendored copy is the whole repository at 1525ddb, unchanged (SOURCE.md is the fleet's own note).
  for (const f of ['SKILL.md', 'references', 'cli/map.py', 'cli/intent-map', 'core/validate.py', 'render/svg.py', 'schemas/epic-map-v3.schema.json', 'tests', 'examples']) {
    assert.equal(existsSync(join(REPO_ROOT, 'skills', 'intent-map', f)), true, f);
  }
});

test('the one install command gives Archie intent-map on a local factory fake', async () => {
  const factory = new FakeFactory({});
  await factory.listen();
  try {
    const lines: string[] = [];
    await installFleet({
      factoryUrl: factory.url,
      token: 'test-admin-token',
      env: { BCL_FLEET_HOME: tempHome() },
      io: { say: (t) => lines.push(t), err: (t) => lines.push(t) },
    });
    assert.deepEqual(factory.agents.get('acme-archie')?.skills, [{ id: 'intent-map', version: '3.0.0' }, { id: 'plan-ops', version: '0.2.0' }, { id: 'triage', version: '0.4.2' }, { id: 'rules', version: '0.4.2' }], lines.join('\n'));
    assert.deepEqual(factory.agents.get('acme-flow')?.skills.map((s) => s.id), ['board-ops', 'flow-ops', 'epic-map', 'onboard-product', 'stories', 'triage', 'rules']);
  } finally {
    await factory.close();
  }
});

const REGISTERED = ['board-ops@0.1.0', 'epic-map@0.2.0', 'review@0.2.0', 'tally@0.2.0', 'qa@0.1.0', 'qa-browser@0.1.0', 'qa-load@0.1.0', 'aws-deploy@0.0.1'];

async function cli(cwd: string, args: string[], home: string, env: Record<string, string> = {}) {
  // Asynchronous: the factory fake runs in this process and must keep answering while the command runs.
  return await new Promise<{ status: number | null; out: string }>((resolve) => {
    const c = spawn(process.execPath, args, {
      cwd, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BCL_FLEET_HOME: home, FACTORY_TOKEN: '', FACTORY_OPERATOR_TOKEN: '', ...env },
    });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => c.kill('SIGKILL'), 60_000);
    c.on('close', (status) => { clearTimeout(timer); resolve({ status, out }); });
  });
}

/** Turns a fresh install by this branch back into what an earlier install from before this change left. */
function makeEarlierInstall(factory: FakeFactory, home: string) {
  const archie = factory.agents.get('acme-archie')!;
  archie.skills = [{ id: 'epic-map', version: '0.2.0' }];
  archie.soul = 'You are Archie (Fleet Architect), the architect of this fleet. You spike, groom, and write epic map data files.';
  const dir = join(home, 'fleet');
  for (const d of readdirSync(dir)) {
    const file = join(dir, d, 'definitions', `${DEFINITION_VERSION}.json`);
    if (!existsSync(file)) continue;
    const def = JSON.parse(readFileSync(file, 'utf8').replace(/^\\uFEFF/, ''));
    const role = def.roles.find((x: { role: string }) => x.role === 'archie');
    role.skills = [{ id: 'epic-map', version: '0.2.0' }];
    role.soul = archie.soul;
    execFileSync('sh', ['-c', 'cat > "$1"', 'sh', file], { input: JSON.stringify(def, null, 2) });
  }
}

test('re-running the one command over an earlier install moves Archie from epic-map to intent-map', async () => {
  const factory = new FakeFactory({ realSkillShapes: true, registeredSkills: [...REGISTERED, 'intent-map@3.0.0'] });
  await factory.listen();
  try {
    const home = tempHome();
    const first = await cli(REPO_ROOT, ['fleet/cli.ts', factory.url], home, { FACTORY_TOKEN: 'test-admin-token' });
    assert.notEqual(first.status, null, first.out);
    makeEarlierInstall(factory, home);
    assert.deepEqual(factory.agents.get('acme-archie')?.skills, [{ id: 'epic-map', version: '0.2.0' }]);
    const again = await cli(REPO_ROOT, ['fleet/cli.ts', factory.url], home, { FACTORY_TOKEN: 'test-admin-token' });
    const skills = factory.agents.get('acme-archie')?.skills ?? [];
    assert.equal(skills.some((s) => s.id === 'intent-map' && s.version === '3.0.0'), true, `${again.out}\n${JSON.stringify(skills)}`);
  } finally {
    await factory.close();
  }
});

test('factory fleet upgrade uses FACTORY_TOKEN and moves Archie from an earlier install to intent-map', async () => {
  const factory = new FakeFactory({ realSkillShapes: true, registeredSkills: [...REGISTERED, 'intent-map@3.0.0'] });
  await factory.listen();
  try {
    const home = tempHome();
    await cli(REPO_ROOT, ['fleet/cli.ts', factory.url], home, { FACTORY_TOKEN: 'test-admin-token' });
    makeEarlierInstall(factory, home);
    const up = await cli(join(REPO_ROOT, 'installer'), ['src/cli.ts', 'fleet', 'upgrade', '--url', factory.url, '--yes'], home, { FACTORY_TOKEN: 'test-admin-token' });
    assert.doesNotMatch(up.out, /to sign in/, up.out);
    const skills = factory.agents.get('acme-archie')?.skills ?? [];
    assert.equal(skills.some((s) => s.id === 'intent-map' && s.version === '3.0.0'), true, `${up.out}\n${JSON.stringify(skills)}`);
  } finally {
    await factory.close();
  }
});

test('when the factory has not approved intent-map yet, the install registers it, reports the adoption as an open step and carries on', async () => {
  // The install registers intent-map's package; like a real factory, the new version waits for its checks and an admin's approval.
  const factory = new FakeFactory({ realSkillShapes: true, registeredSkills: REGISTERED, approveOnRegister: false });
  await factory.listen();
  try {
    const lines: string[] = [];
    const result = await installFleet({
      factoryUrl: factory.url,
      token: 'test-admin-token',
      env: { BCL_FLEET_HOME: tempHome() },
      io: { say: (t) => lines.push(t), err: (t) => lines.push(t) },
    });
    const text = lines.join('\n');
    assert.equal(factory.catalogSkills.get('intent-map@3.0.0'), 'pending', text);
    assert.match(text, /Open step: the factory refused the intent-map skill adoption on acme-archie \(HTTP 409, skill_not_approved\)/, text);
    assert.equal(result.code, 4, text);
    assert.equal(factory.agents.has('acme-thanos'), true);
  } finally {
    await factory.close();
  }
});

test('the vendored intent-map files match BeerCanLabs/intent-map only by content recorded in SOURCE.md', () => {
  const source = readFileSync(join(REPO_ROOT, 'skills', 'intent-map', 'SOURCE.md'), 'utf8');
  assert.match(source, /whole repository, unchanged/);
});

test('the factory package for intent-map holds the vendored skill unchanged plus the factory manifest and entry', () => {
  const out = mkdtempSync(join(tmpdir(), 'intent-map-pack-'));
  execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'pack-intent-map.mjs'), join(out, 'pkg')], { cwd: REPO_ROOT });
  const x = join(out, 'x');
  execFileSync('mkdir', ['-p', x]);
  execFileSync('tar', ['-xzf', join(out, 'pkg', 'intent-map-3.0.0.tar.gz'), '-C', x]);
  const manifest = readFileSync(join(x, 'skill.yaml'), 'utf8');
  assert.match(manifest, /^spec: 1$/m);
  assert.match(manifest, /^id: intent-map$/m);
  assert.match(manifest, /^version: 3\.0\.0$/m);
  assert.match(manifest, /^entry: intent_map$/m);
  assert.match(manifest, /^smoke:$/m);
  // The skill's files are unchanged at the package root (not under vendor/, which is for third-party dependencies).
  const v = x;
  assert.equal(existsSync(join(x, 'vendor')), false);
  for (const f of ['SKILL.md', 'references/visual-spec.md', 'cli/map.py', 'core/validate.py', 'render/html.py', 'schemas/initiative-map-v1.schema.json']) {
    assert.equal(existsSync(join(v, f)), true, f);
  }
  assert.equal(existsSync(join(x, 'intent_map.py')), true, 'intent_map.py');
  for (const f of ['SKILL.md', 'cli/map.py', 'core/validate.py', 'render/svg.py', 'schemas/epic-map-v3.schema.json']) {
    assert.equal(readFileSync(join(v, f), 'utf8'), readFileSync(join(REPO_ROOT, 'skills', 'intent-map', f), 'utf8'), f);
  }
  const tools = execFileSync('python3', ['-c', 'import intent_map, json; print(json.dumps([t["name"] for t in intent_map.tools()]))'], { cwd: x, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(tools), ['intent_map_instructions', 'intent_map_validate', 'intent_map_derive', 'intent_map_convert', 'intent_map_render']);
  const check = execFileSync('python3', ['-c', [
    'import intent_map, json',
    'epic = json.load(open("examples/webhook-delivery.json"))',
    'init = json.load(open("examples/platform-modernization.json"))',
    'assert json.loads(intent_map.validate({"map": epic}, {}))["ok"]',
    'assert json.loads(intent_map.validate({"map": init}, {}))["ok"]',
    'assert intent_map.render({"map": epic}, {}).startswith("<!DOCTYPE html>")',
    'assert intent_map.render({"map": init}, {}).startswith("<!DOCTYPE html>")',
    'assert "Intent Map" in intent_map.instructions({}, {})',
    'print("ok")',
  ].join('\n')], { cwd: x, encoding: 'utf8' });
  assert.equal(check.trim(), 'ok');
  execFileSync('python3', ['-m', 'unittest', 'discover'], { cwd: x, stdio: 'pipe' });
});
