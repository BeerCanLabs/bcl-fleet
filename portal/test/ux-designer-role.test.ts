import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, uxDesignerEnabled } from '../src/config/schema.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

test('fleet role list has an optional UX Designer that is off unless configured', () => {
  const roles = read('process/roles.md');
  assert.match(roles, /UX Designer/);
  assert.match(roles, /off unless configured/);
  assert.match(roles, /fleet\.uxDesigner/);
  assert.equal(uxDesignerEnabled(DEFAULTS), false);
  assert.equal(DEFAULTS.fleet.uxDesigner, null);
});

test('UX Designer skill adds criteria, asks for mockups, posts verdicts, and forbids merge, deploy, and product decisions', () => {
  const skill = `${read('skills/ux-designer/SKILL.md')}\n${read('skills/ux-designer/skill.yaml')}`;
  assert.match(skill, /UX acceptance criteria|Adds UX acceptance criteria|add-ux-criteria/i);
  assert.match(skill, /mockup/i);
  assert.match(skill, /verdict/i);
  assert.match(skill, /never merge|Never merges|\*\*Merge\*\*/i);
  assert.match(skill, /never deploy|Never.*[Dd]eploy|\*\*Deploy\*\*/i);
  assert.match(skill, /product decisions/i);
  assert.match(skill, /fleet\.uxDesigner/);
  assert.doesNotMatch(read('skills/ux-designer/skill.yaml'), /contents:\s*write/);
  assert.doesNotMatch(read('skills/ux-designer/skill.yaml'), /actions:\s*write/);
});

test('model and verdict policy stay undecided in the role and skill', () => {
  const text = `${read('process/roles.md')}\n${read('skills/ux-designer/SKILL.md')}\n${read('process/tunables.md')}`;
  assert.match(text, /model/);
  assert.match(text, /undecided|unset/);
  assert.match(text, /required or advisory|required vs advisory/);
  assert.equal(DEFAULTS.fleet.uxDesigner, null);
});
