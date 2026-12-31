// The commands that AGENTS.md and docs/it give are ones the installer takes, and the answers written once reach the plan, the
// install and the agents. They are run here as they are written, against a local factory fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACTIONS_NOTE, WHO_APPROVES_ACTIONS } from '../../access/action-grants.ts';
import { parseFleetArgs } from '../src/args.ts';
import { runFleet } from '../src/command.ts';
import { REPO_ROOT } from '../src/definition.ts';
import { TEST_PORTAL_IMAGE } from './fake-factory.ts';
import { captureIo, tempHome, withFactory } from './helpers.ts';

const read = (path: string) => readFileSync(join(REPO_ROOT, path), 'utf8');
/** Each command of a guide, as the arguments the installer gets. */
const commands = (path: string) => [...read(path).matchAll(/node installer\/src\/cli\.ts fleet ([a-z]+ --[^`\n]*)/g)].map((m) => [...m[1]!.trim().matchAll(/"([^"]*)"|(\S+)/g)].map((x) => x[1] ?? x[2]!));
const GUIDES = ['AGENTS.md', 'docs/it/install.md'];

test('every command in the guides is one the installer takes, in the one form', () => {
  for (const guide of [...GUIDES, 'installer/README.md']) {
    const all = commands(guide);
    assert.ok(all.length, guide);
    for (const args of all) assert.doesNotThrow(() => parseFleetArgs(args), `${guide}: ${args.join(' ')}`);
  }
  for (const guide of GUIDES) {
    const all = commands(guide);
    // The plan and the install say the same answers, or what the person saw is not what is installed.
    const installs = all.filter((a) => a[0] === 'install').map((a) => parseFleetArgs(a));
    assert.deepEqual([installs.map((o) => o.planOnly), new Set(installs.map((o) => o.answers)).size, Boolean(installs[0]!.answers)], [[true, false], 1, true], guide);
    const approve = all.filter((a) => a[0] === 'approve').map((a) => parseFleetArgs(a));
    assert.deepEqual(approve.map((o) => [Boolean(o.list), Boolean(o.toldByPerson)]), [[false, false], [true, true]], guide);
    // One statement on who approves.
    assert.match(read(guide).replace(/\s+/g, ' ').replaceAll('`', ''), /factory admin who may set policy (\(policy\.set\) )?and decide on skills/, guide);
  }
  assert.match(WHO_APPROVES_ACTIONS, /factory admin who may set policy \(policy\.set\) and decide on skills/);
  assert.match(ACTIONS_NOTE, /fleet approve lists exactly what waits/);
  assert.ok(read('portal/src/setup/steps.ts').includes('docs/it/install.md'), 'the portal\'s own step leads to the same guide');
});

test('AGENTS.md followed as it is written: the answers reach the plan, the install and the agents, and then the agents are approved', async () => {
  const answers = JSON.parse(/```json\n\s*(\{.*\})/.exec(read('AGENTS.md').split('## No portal yet')[1]!)![1]!) as { company: string; repos: string[] };
  assert.notEqual(answers.company, '');
  await withFactory({ approvals: {}, approveOnRegister: false }, async (f) => {
    const home = tempHome();
    const file = join(home, 'answers.json');
    writeFileSync(file, JSON.stringify({ ...answers, company: 'widgets' }));
    const env = { BCL_FLEET_HOME: home, FACTORY_TOKEN: 'test-token' };
    const filled: Record<string, string> = { 'https://<factory>': f.url, 'answers.json': file, '<repository>@sha256:<digest>': TEST_PORTAL_IMAGE, '<what they said>': 'yes, approve all of that' };
    const run = async (args: string[]) => { const io = captureIo(); const code = await runFleet(args.map((a) => filled[a] ?? a), io.io, { env }); return { code, text: io.stdout + io.stderr }; };
    const [plan, install, list, approve] = commands('AGENTS.md') as [string[], string[], string[], string[]];
    const planned = await run(plan);
    assert.equal(planned.code, 0, planned.text);
    assert.match(planned.text, /widgets-cody/);
    assert.deepEqual(f.writes, []);
    const done = await run(install);
    assert.equal(done.code, 4, done.text);
    assert.ok(['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'].every((r) => f.agents.has(`widgets-${r}`)), [...f.agents.keys()].join());
    const flow = f.agents.get('widgets-flow')!;
    for (const repo of answers.repos) assert.ok((flow.policy.env as Record<string, string>).SDLC_FLEET_CONFIG!.includes(repo));
    assert.match(done.text, new RegExp(`Next: node installer/src/cli\\.ts fleet approve --url ${f.url}`));
    for (const p of f.packages.values()) p.tests = 'passed';
    const shown = await run(list);
    filled['<id>'] = /^List (\w+)$/m.exec(shown.text)![1]!;
    assert.equal((await run(approve)).code, 0);
    assert.equal((await run(list)).code, 0);
  });
});
