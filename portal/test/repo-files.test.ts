// What the factory writes into a new repo (portal/src/setup/repo-files.ts) is what Flo reads there (skills/onboard-product).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REPO_RULESET, repoFiles, starterWorkflow } from '../src/setup/repo-files.ts';
import { agentWorkflow, WORKFLOWS } from '../../thanos/src/agent-workflows.ts';

const SKILL = fileURLToPath(new URL('../../skills/onboard-product', import.meta.url));
const asFlo = (code: string, input: unknown): string => execFileSync('python3', ['-c', `import json, sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import onboard_product as skill
given = json.loads(sys.stdin.read())
${code}`, SKILL], { input: JSON.stringify(input), encoding: 'utf8' });

test('the starter workflow is the one Flo writes, for any branch name', () => {
  for (const branch of ['main', 'release/1.x']) assert.equal(starterWorkflow(branch), asFlo('sys.stdout.write(skill._starter_workflow_text(given))', branch));
});

test('Flo counts a branch with the factory\'s rules as protected', () => {
  assert.deepEqual(JSON.parse(asFlo('print(json.dumps(skill._missing_protection(given)))', REPO_RULESET.rules)), []);
});

test('the first files: sdlc.yaml, the starter workflow unless a template brings its own, and the two job files', () => {
  const files = repoFiles({ sdlcYaml: 'a: 1', baseBranch: 'main', template: null });
  assert.deepEqual(files.map((f) => f.path), ['sdlc.yaml', '.github/workflows/test.yml', WORKFLOWS.tessa, WORKFLOWS.thanos]);
  assert.deepEqual([files[0]!.content, files[2]!.content], ['a: 1\n', agentWorkflow('tessa')]);
  assert.ok(!repoFiles({ sdlcYaml: 'a: 1\n', baseBranch: 'main', template: 'acme/t' }).some((f) => f.path.endsWith('test.yml')));
});
