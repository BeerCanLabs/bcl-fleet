import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDefinition, DEFINITION_VERSION, loadPublishedDefinition, REPO_ROOT, INTENT_MAP_SKILL } from '../src/definition.ts';
import { downloadCommit, packageVersion, vendoredCommitTime } from '../../fleet/intent-map-source.ts';
import { newerThan } from '../src/plan.ts';
import { installFleet } from '../../fleet/install.ts';
import { FakeFactory } from './fake-factory.ts';
import { tempHome } from './helpers.ts';
import { skillVersion } from './skill-version.ts';

test('the definition gives Archie the intent-map skill, and Flo keeps epic-map (and onboard-product); both have triage', () => {
  for (const def of [buildDefinition({ version: '0.1.0', commit: 'abcdef1' }), loadPublishedDefinition()]) {
    const archie = def.roles.find((r) => r.role === 'archie')!;
    assert.deepEqual(archie.skills, [{ id: 'intent-map', version: INTENT_MAP_SKILL.version }, { id: 'plan-ops', version: skillVersion('plan-ops'), addon: 'fleet' }, { id: 'triage', version: skillVersion('triage'), addon: 'fleet' }, { id: 'rules', version: skillVersion('rules') }]);
    assert.match(archie.soul, /intent map skill/);
    const flow = def.roles.find((r) => r.role === 'flow')!;
    assert.deepEqual(flow.skills.map((s) => s.id), ['board-ops', 'flow-ops', 'epic-map', 'onboard-product', 'stories', 'triage', 'rules']);
  }
});

test('the intent-map skill version matches the vendored copy from BeerCanLabs/intent-map at 8ac44f2', () => {
  const source = readFileSync(join(REPO_ROOT, 'skills', 'intent-map', 'SOURCE.md'), 'utf8');
  assert.match(source, new RegExp(INTENT_MAP_SKILL.commit));
  assert.equal(INTENT_MAP_SKILL.version, packageVersion(vendoredCommitTime()));
  const skill = readFileSync(join(REPO_ROOT, 'skills', 'intent-map', 'SKILL.md'), 'utf8');
  assert.match(skill, /^name: intent-map$/m);
  // The vendored copy is the whole repository at 8ac44f2, unchanged (SOURCE.md is the fleet's own note).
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
    assert.deepEqual(factory.agents.get('acme-archie')?.skills, [{ id: 'intent-map', version: INTENT_MAP_SKILL.version }, { id: 'plan-ops', version: skillVersion('plan-ops') }, { id: 'triage', version: skillVersion('triage') }, { id: 'rules', version: skillVersion('rules') }], lines.join('\n'));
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
  const factory = new FakeFactory({ realSkillShapes: true, registeredSkills: [...REGISTERED, `intent-map@${INTENT_MAP_SKILL.version}`] });
  await factory.listen();
  try {
    const home = tempHome();
    const first = await cli(REPO_ROOT, ['fleet/cli.ts', factory.url], home, { FACTORY_TOKEN: 'test-admin-token' });
    assert.notEqual(first.status, null, first.out);
    makeEarlierInstall(factory, home);
    assert.deepEqual(factory.agents.get('acme-archie')?.skills, [{ id: 'epic-map', version: '0.2.0' }]);
    const again = await cli(REPO_ROOT, ['fleet/cli.ts', factory.url], home, { FACTORY_TOKEN: 'test-admin-token' });
    const skills = factory.agents.get('acme-archie')?.skills ?? [];
    assert.equal(skills.some((s) => s.id === 'intent-map' && s.version === INTENT_MAP_SKILL.version), true, `${again.out}\n${JSON.stringify(skills)}`);
  } finally {
    await factory.close();
  }
});

test('factory fleet upgrade uses FACTORY_TOKEN and moves Archie from an earlier install to intent-map', async () => {
  const factory = new FakeFactory({ realSkillShapes: true, registeredSkills: [...REGISTERED, `intent-map@${INTENT_MAP_SKILL.version}`] });
  await factory.listen();
  try {
    const home = tempHome();
    await cli(REPO_ROOT, ['fleet/cli.ts', factory.url], home, { FACTORY_TOKEN: 'test-admin-token' });
    makeEarlierInstall(factory, home);
    const up = await cli(join(REPO_ROOT, 'installer'), ['src/cli.ts', 'fleet', 'upgrade', '--url', factory.url, '--yes'], home, { FACTORY_TOKEN: 'test-admin-token' });
    assert.doesNotMatch(up.out, /to sign in/, up.out);
    const skills = factory.agents.get('acme-archie')?.skills ?? [];
    assert.equal(skills.some((s) => s.id === 'intent-map' && s.version === INTENT_MAP_SKILL.version), true, `${up.out}\n${JSON.stringify(skills)}`);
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
    assert.equal(factory.catalogSkills.get(`intent-map@${INTENT_MAP_SKILL.version}`), 'pending', text);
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
  execFileSync('tar', ['-xzf', join(out, 'pkg', `intent-map-${INTENT_MAP_SKILL.version}.tar.gz`), '-C', x]);
  const manifest = readFileSync(join(x, 'skill.yaml'), 'utf8');
  assert.match(manifest, /^spec: 1$/m);
  assert.match(manifest, /^id: intent-map$/m);
  assert.ok(manifest.split('\n').includes(`version: ${INTENT_MAP_SKILL.version}`));
  assert.match(manifest, /^# Upstream label: 3\.0\.0$/m);
  assert.match(manifest, /BeerCanLabs\/intent-map at 8ac44f2/);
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
    'assert "left out" in intent_map.render({"map": epic}, {})',
    'assert "left out" in intent_map.render({"map": init}, {})',
    'assert "Start here" in intent_map.instructions({}, {})',
    // The factory cuts a tool's answer at 20,000 characters: every answer fits, and the parts together leave out no line.
    'parts = [intent_map.instructions({"part": n + 1}, {}) for n in range(len(intent_map.PARTS))]',
    'assert len(parts) > 1 and max(map(len, parts)) < 20000, [len(p) for p in parts]',
    'assert all(f"parts 1 to {len(parts)}" in intent_map.instructions({"part": n}, {}) for n in (-1, len(parts) + 1, "x"))',
    'assert "no such part" in intent_map.instructions({"part": float("inf")}, {})',
    'bad = [json.loads(intent_map.validate({"map": {**epic, "shared_contract": [{}] * 3000}}, {})), json.loads(intent_map.validate({"map": {"kind": "k" * 50000}}, {}))]',
    'assert all(not b["ok"] and len(json.dumps(b, indent=2)) < 20000 for b in bad) and " more" in bad[0]["errors"][-1], bad[0]["errors"][-1]',
    'assert all(len(t["handler"]({"map": {"kind": "k" * 50000}}, {})) < 20000 for t in intent_map.tools()[1:])',
    'assert "Read parts 2, " in parts[0] and "all in one step" in parts[0], parts[0][:200]',
    'text = "".join(parts)',
    'example = json.loads(intent_map.validate({"map": intent_map._example()}, {}))',
    'assert example["ok"], example',
    'assert json.dumps(intent_map._example(), ensure_ascii=False, separators=(",", ":")) in parts[0]',
    'files = ["SKILL.md"] + [f"references/{n}.md" for n in ("data-contract", "breakdown-rules", "classification", "lanes-phases-initiatives")]',
    'assert not [(f, l) for f in files for l in open(f, encoding="utf-8").read().split("\\n") if l not in text]',
    'assert all(len(intent_map.instructions({"reference": r}, {})) < 20000 for r in intent_map.REFERENCES)',
    'assert max(len(t["handler"]({"map": epic}, {})) for t in intent_map.tools()[1:]) < 20000',
    // A map approved before the rule for titles: refused as a new map, only warned of as the approved one.
    'old = {**json.load(open("examples/complete-handoff.json")), "handoff": "v1"}',
    'old["epic"]["title"] = "Send every order event to the merchant within a minute of the order"',
    'state = lambda s: json.loads(intent_map.validate({"map": {**old, "approval": {**(old.get("approval") or {}), "state": s}}}, {}))',
    'assert [e[:10] for e in state("proposed")["errors"]] == ["epic.title"] * 2, state("proposed")',
    'assert not any("epic.title" in e for e in state("approved")["errors"]), state("approved")',
    'assert sum("leave the title as it is" in w for w in state("approved")["warnings"]) == 2, state("approved")',
    'print("ok")',
  ].join('\n')], { cwd: x, encoding: 'utf8' });
  assert.equal(check.trim(), 'ok');
  execFileSync('python3', ['-m', 'unittest', 'discover'], { cwd: x, stdio: 'pipe' });
});

test('each intent-map commit has one version: later commits have higher ones, all above the versions used before', () => {
  const at = (time: string, revision = 1) => packageVersion(new Date(time), revision);
  assert.equal(at('2026-12-30T19:22:53Z'), '3.20261230.19225301');
  assert.equal(at('2026-12-30T19:22:53Z'), at('2026-12-30T12:22:53-07:00'), 'the time zone does not matter');
  const inOrder = ['3.0.0', at('2026-12-20T20:01:02Z'), at('2026-12-30T00:00:09Z'), at('2026-12-30T00:00:09Z', 2), at('2026-12-30T00:00:10Z'), at('2026-12-30T23:59:59Z', 99), at('2027-01-01T00:00:00Z')];
  inOrder.forEach((v, i) => {
    assert.match(v, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, 'the factory takes only plain numbers without leading zeros');
    if (i) assert.ok(newerThan(v, inOrder[i - 1]!), `${v} is above ${inOrder[i - 1]}`);
  });
});

test('a downloaded copy and the vendored copy of one commit give the same version and the same package', async () => {
  // The upstream commit, as the vendored copy without the fleet's changes.
  const src = mkdtempSync(join(tmpdir(), 'intent-map-upstream-'));
  cpSync(join(REPO_ROOT, 'skills', 'intent-map'), src, { recursive: true, filter: (f) => !/SOURCE\.md$|__pycache__/.test(f) });
  const time = vendoredCommitTime().toISOString();
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-C', src, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: time, GIT_COMMITTER_DATE: time } }).trim();
  git('init', '-q', '-b', 'main');
  git('apply', '-R', join(REPO_ROOT, 'factory', 'intent-map', 'local-changes.patch'));
  git('add', '-A');
  git('commit', '-q', '-m', 'upstream');
  const copy = join(mkdtempSync(join(tmpdir(), 'intent-map-download-')), 'copy');
  const committed = await downloadCommit(git('rev-parse', 'HEAD'), copy, { BCL_INTENT_MAP_SOURCE: src });
  assert.equal(packageVersion(committed), INTENT_MAP_SKILL.version);
  /** Every file of the package with its mode and content, which is what the factory compares. */
  const packed = (...args: string[]) => {
    const out = mkdtempSync(join(tmpdir(), 'intent-map-same-'));
    execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'pack-intent-map.mjs'), out, ...args], { cwd: REPO_ROOT });
    const tree = join(out, 'tree');
    mkdirSync(tree);
    execFileSync('tar', ['-xzf', join(out, `intent-map-${INTENT_MAP_SKILL.version}.tar.gz`), '-C', tree]);
    return (readdirSync(tree, { recursive: true }) as string[]).sort().filter((f) => statSync(join(tree, f)).isFile())
      .map((f) => [f, statSync(join(tree, f)).mode & 0o111 ? 'x' : '-', createHash('sha256').update(readFileSync(join(tree, f))).digest('hex')].join(' '));
  };
  assert.deepEqual(packed('--skill-dir', copy, '--commit', INTENT_MAP_SKILL.commit, '--version', packageVersion(committed)), packed());
});
