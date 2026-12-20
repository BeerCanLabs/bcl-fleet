import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FLEET_AGENTS, displayName } from '../names.ts';
import { fleetIds, jurorId } from '../ids.ts';
import { deprecationWarning } from '../config.ts';
import { finopsEstimateHeader, registration } from '../register.ts';
import { renamePlan } from '../rename.ts';
import { adopterVisibleHits } from '../adopter-visible.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..');

test('seven fixed display names and titles', () => {
  assert.deepEqual(FLEET_AGENTS.map((a) => a.displayName), [
    'Flow (Fleet Scrum Master)',
    'Archie (Fleet Architect)',
    'Cody (Fleet Software Engineer)',
    'Rev (Fleet Code Reviewer)',
    'Tessa (Fleet QA Engineer)',
    'Thanos (Fleet CloudOps)',
    'Finley (Fleet FinOps)',
  ]);
  assert.equal(displayName('finops'), 'Finley (Fleet FinOps)');
});

test('Finley is fixed; old finops name is ignored with one warning', () => {
  const warnings: string[] = [];
  const reg = registration('acme', { finops: { name: 'Treasury Bot' }, conductor: { name: 'Old Flow' } }, (m) => warnings.push(m));
  assert.equal(reg.names.finops, 'Finley (Fleet FinOps)');
  assert.equal(reg.agents.find((a) => a.role === 'finops')?.name, 'Finley (Fleet FinOps)');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /fleet\.finops\.name/);
  assert.match(warnings[0]!, /ignored/);
  assert.equal(deprecationWarning({}), null);
  assert.equal(finopsEstimateHeader(), 'Finley (Fleet FinOps) estimate');
});

test('registration uses display names and company-scoped ids, never a publisher juror id', () => {
  const reg = registration('acme');
  assert.equal(reg.agents.length, 7);
  for (const agent of reg.agents) {
    assert.match(agent.name, / \(Fleet .+\)$/);
    assert.ok(agent.id.startsWith('acme-'));
    assert.equal(adopterVisibleHits(JSON.stringify(agent)).length, 0);
  }
  assert.equal(reg.juror.id, 'acme-juror');
  assert.equal(jurorId('acme'), 'acme-juror');
  assert.equal(fleetIds('acme').reviewer, 'acme-pr-reviewer');
  assert.equal(adopterVisibleHits(JSON.stringify(reg)).length, 0);
});

test('rename sets display names and leaves bound roles alone', () => {
  const plan = renamePlan('acme', { existing_agents: { finops: 'treasury' } });
  assert.equal(plan.targets.length, 6);
  assert.ok(plan.targets.every((t) => t.displayName.endsWith(')') && t.id.startsWith('acme-')));
  assert.deepEqual(plan.skipped, [{ role: 'finops', id: 'treasury', reason: 'bound to an existing agent' }]);
  assert.ok(!plan.targets.some((t) => t.role === 'finops' || t.id === 'treasury'));
});

test('adopter docs list the seven display names and do not name a publisher', () => {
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
