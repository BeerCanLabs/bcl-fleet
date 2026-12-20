import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { buildDefinition, loadPublishedDefinition, REPO_ROOT, INTENT_MAP_SKILL } from '../src/definition.ts';
import { installFleet } from '../../fleet/install.ts';
import { FakeFactory } from './fake-factory.ts';
import { tempHome } from './helpers.ts';

test('the definition gives Archie the intent-map skill, and Flow keeps epic-map', () => {
  for (const def of [buildDefinition({ version: '0.1.0', commit: 'abcdef1' }), loadPublishedDefinition('0.1.0')]) {
    const archie = def.roles.find((r) => r.role === 'archie')!;
    assert.deepEqual(archie.skills, [{ id: 'intent-map', version: '3.0.0' }]);
    assert.match(archie.soul, /intent map skill/);
    const flow = def.roles.find((r) => r.role === 'flow')!;
    assert.deepEqual(flow.skills.map((s) => s.id), ['board-ops', 'epic-map']);
  }
});

test('the intent-map skill version matches the vendored copy from BeerCanLabs/intent-map at 09fc35e', () => {
  const source = readFileSync(join(REPO_ROOT, 'skills', 'intent-map', 'SOURCE.md'), 'utf8');
  assert.match(source, new RegExp(INTENT_MAP_SKILL.commit));
  assert.equal(INTENT_MAP_SKILL.version, '3.0.0');
  const skill = readFileSync(join(REPO_ROOT, 'skills', 'intent-map', 'SKILL.md'), 'utf8');
  assert.match(skill, /^name: intent-map$/m);
  // The vendored copy is SKILL.md and references/ only; it has no fleet or factory skill.yaml.
  assert.deepEqual(readdirSync(join(REPO_ROOT, 'skills', 'intent-map')).sort(), ['SKILL.md', 'SOURCE.md', 'references']);
  assert.equal(existsSync(join(REPO_ROOT, 'skills', 'intent-map', 'skill.yaml')), false);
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
    assert.deepEqual(factory.agents.get('acme-archie')?.skills, [{ id: 'intent-map', version: '3.0.0' }], lines.join('\n'));
    assert.deepEqual(factory.agents.get('acme-flow')?.skills.map((s) => s.id), ['board-ops', 'epic-map']);
  } finally {
    await factory.close();
  }
});
