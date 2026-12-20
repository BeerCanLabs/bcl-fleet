import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FLEET_AGENTS, displayName } from '../names.ts';
import { fleetIds, jurorId } from '../ids.ts';
import { deprecationWarning } from '../config.ts';
import { registration } from '../register.ts';
import { renamePlan } from '../rename.ts';
import { adopterVisibleHits } from '../adopter-visible.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..');

test('six fixed display names and titles; Finley is not a fleet agent', () => {
  assert.deepEqual(FLEET_AGENTS.map((a) => a.displayName), [
    'Flow (Fleet Scrum Master)',
    'Archie (Fleet Architect)',
    'Cody (Fleet Software Engineer)',
    'Rev (Fleet Code Reviewer)',
    'Tessa (Fleet QA Engineer)',
    'Thanos (Fleet CloudOps)',
  ]);
  assert.equal(FLEET_AGENTS.length, 6);
  assert.ok(!FLEET_AGENTS.some((a) => /finley|finops/i.test(`${a.role} ${a.displayName} ${a.idSuffix}`)));
});

test('old per-agent name settings, including the FinOps name, are ignored with one warning', () => {
  const warnings: string[] = [];
  const reg = registration('acme', { finops: { name: 'Treasury Bot' }, conductor: { name: 'Old Flow' } }, (m) => warnings.push(m));
  assert.ok(!reg.agents.some((a) => a.id.endsWith('-finops')));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /fleet\.finops\.name/);
  assert.match(warnings[0]!, /ignored/);
  assert.equal(deprecationWarning({}), null);
  });

test('registration uses display names and company-scoped ids, never a publisher juror id', () => {
  const reg = registration('acme');
  assert.equal(reg.agents.length, 6);
  for (const agent of reg.agents) {
    assert.match(agent.name, / \(Fleet .+\)$/);
    assert.ok(agent.id.startsWith('acme-'));
    assert.equal(adopterVisibleHits(JSON.stringify(agent)).length, 0);
  }
  assert.equal(reg.juror.id, 'acme-juror');
  assert.equal(jurorId('acme'), 'acme-juror');
  assert.equal(fleetIds('acme').reviewer, 'acme-rev');
  assert.equal(fleetIds('acme').conductor, 'acme-flow');
  assert.equal(adopterVisibleHits(JSON.stringify(reg)).length, 0);
});

test('rename sets display names and leaves bound roles alone', () => {
  const plan = renamePlan('acme', { existing_agents: { 'ops-leader': 'acme-ops' } });
  assert.equal(plan.targets.length, 5);
  assert.ok(plan.targets.every((t) => t.displayName.endsWith(')') && t.id.startsWith('acme-')));
  assert.deepEqual(plan.skipped, [{ role: 'ops', id: 'acme-ops', reason: 'bound to an existing agent' }]);
  assert.ok(!plan.targets.some((t) => t.role === 'ops' || t.id === 'acme-ops'));
});

test('adopter docs list the six display names and do not name a publisher', () => {
  const docs = [
    'process/roles.md',
    'docs/it/install.md',
    'docs/it/README.md',
    'docs/product-teams/README.md',
    'fleet/README.md',
  ];
  for (const rel of docs) {
    const text = readFileSync(join(ROOT, rel), 'utf8');
    assert.equal(adopterVisibleHits(text).length, 0, rel);
  }
  const roles = readFileSync(join(ROOT, 'process/roles.md'), 'utf8');
  for (const name of FLEET_AGENTS.map((a) => a.displayName)) assert.match(roles, new RegExp(name.replace(/[()]/g, '\\$&')));
});
