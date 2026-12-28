// On a factory that refuses every action nobody approved (agent-factory TSK-722), install, upgrade and status say what
// waits and who can approve it. Local factory fake; no real factory is asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { runFleet } from '../src/command.ts';
import { installFleet } from '../../fleet/install.ts';
import { actionGaps } from '../../access/action-grants.ts';
import { planFleet, renderPlan } from '../src/plan.ts';
import { buildDefinition } from '../src/definition.ts';
import { collectAnswers, parseAnswers } from '../src/prompts.ts';
import { captureIo, sampleAnswers, tempHome, withFactory } from './helpers.ts';

const action = (method: string, path: string, approved: boolean) => ({ id: path, method, path, approved, hold: false });
const github = (...actions: unknown[]) => ({ applies: true, systems: [{ system: 'github', allowed: true, actions }] });

test('what waits is read from the factory\'s answer: only allowed systems, and a system for which nothing is declared', () => {
  assert.deepEqual(actionGaps(github(action('GET', '/a', true))), []);
  assert.deepEqual(actionGaps(github(action('GET', '/a', true), action('POST', '/b', false))), [{ system: 'github', waiting: ['POST /b'] }]);
  assert.deepEqual(actionGaps(github()), [{ system: 'github', waiting: [], nothingDeclared: true }]);
  assert.deepEqual(actionGaps({ applies: true, systems: [{ system: 'jira', allowed: false, actions: [action('GET', '/a', false)] }, { system: 'slack', allowed: true, actions: [] }] }), []);
  assert.deepEqual(actionGaps({ applies: false }), []);
  assert.equal(actionGaps({ error: 'x' }), undefined);
});

test('upgrade and status name the actions that wait and who can approve them; status exits 3', async () => {
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const home = tempHome();
    const env = { BCL_FLEET_HOME: home, FACTORY_TOKEN: 'test-token', BCL_FACTORY_DEPLOYMENTS_DIR: join(home, 'no-deployments') };
    const lines: string[] = [];
    await installFleet({ factoryUrl: f.url, token: 'test-token', env, io: { say: (x) => lines.push(x), err: (x) => lines.push(x) } });
    f.chooseModels();
    for (const r of ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos']) f.grantApp(`acme-${r}`, ['acme/web'], []);
    const run = async (...args: string[]) => { const io = captureIo(); const code = await runFleet([...args, '--url', f.url], io.io, { env }); return { code, out: io.stdout + io.stderr }; };

    const before = await run('status');
    assert.doesNotMatch(before.out, /Approved actions/, 'a factory without approved actions has nothing to say');

    for (const id of f.agents.keys()) f.actionGrants.set(id, github(action('GET', '/repos/{owner}/{repo}', true)));
    const fine = await run('status');
    assert.equal(fine.code, before.code);
    assert.match(fine.out, /ok +acme-cody, for the skills it has\n/);

    f.actionGrants.set('acme-cody', github(action('GET', '/repos/{owner}/{repo}', true), action('POST', '/repos/{owner}/{repo}/pulls', false)));
    f.actionGrants.set('acme-rev', github());
    const waits = await run('status');
    assert.equal(waits.code, 3, waits.out);
    assert.match(waits.out, /waiting +acme-cody: 1 action on github waits for approval, and the factory refuses it until then \(POST \/repos\/\{owner\}\/\{repo\}\/pulls\)/);
    assert.match(waits.out, /waiting +acme-rev: the factory refuses everything it does on github, reading included/);
    assert.match(waits.out, /Who can approve actions: a factory admin who may set policy \(policy\.set\)/);
    const plan = await run('upgrade', '--plan-only');
    assert.match(plan.out, /acme-cody: 1 action on github waits for approval/);
    assert.match(plan.out, /acme-rev: the factory refuses everything it does on github/);
    // The factory was upgraded before the fleet: what gets the agents going again.
    for (const { out } of [waits, plan]) assert.match(out, /FACTORY_ENFORCE_DECLARED_ACTIONS=false on the factory only records what it would refuse/);

    // A factory without the rule, with a skill version still to adopt: approve it before the factory is upgraded.
    f.actionGrants.clear();
    assert.doesNotMatch((await run('upgrade', '--plan-only')).out, /before the factory is upgraded/, 'nothing is open');
    f.agents.get('acme-cody')!.skills = [{ id: 'self-check', version: '0.1.0' }];
    assert.match((await run('upgrade', '--plan-only')).out, /Approve the skill adoptions of this fleet release before the factory is upgraded/);
  });
});

test('a system that is only proposed is named as missing; when the list may not be read, that is said', async () => {
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const env = { BCL_FLEET_HOME: tempHome(), FACTORY_TOKEN: 'test-token', BCL_FACTORY_DEPLOYMENTS_DIR: join(tempHome(), 'no-deployments') };
    const plan = async () => { const io = captureIo(); await installFleet({ factoryUrl: f.url, token: 'test-token', env, io: { say: (x) => io.io.stdout.write(`${x}\n`), err: (x) => io.io.stderr.write(`${x}\n`) } }); return io.stdout + io.stderr; };
    f.proposedSystems = ['github'];
    const first = await plan();
    assert.match(first, /adopt self-check [\d.]+ on acme-cody/);
    assert.match(first, /Who can approve actions: a factory admin who may set policy \(policy\.set\)/, 'the one-command install says it too');
    assert.match(await plan(), /does not list the system github; add it and have it approved, unless acme-flow/);
    f.proposedSystems = [];
    f.systems = null;
    assert.match(await plan(), /could not confirm that the factory has the systems github/);
  });
});

test('a new team is not offered Slack or Teams; a team that has one keeps it and is told that nobody answers there', async () => {
  const definition = buildDefinition({ version: '0.1.0', commit: 'abcdef1' });
  const ask = async (chat: string) => {
    let said = '';
    const io = { write: (t: string) => { said += t; }, question: async (q: string) => (/Chat/.test(q) ? chat : 'acme/web') };
    const answers = await collectAnswers({ definition, surfaces: ['discord', 'slack', 'teams'], io, seed: { company: 'acme' } } as unknown as Parameters<typeof collectAnswers>[0]);
    return { said, answers };
  };
  const { said, answers } = await ask('discord');
  assert.match(said, /Chat surfaces available: discord\nSlack and Microsoft Teams are not available yet: no fleet agent reads or answers there\./);
  assert.deepEqual(answers.chatSurfaces, ['discord']);
  await assert.rejects(ask('slack'), /Slack is not available yet.*Leave it out/);

  const kept = planFleet({ definition, answers: { ...parseAnswers(sampleAnswers), chatSurfaces: ['slack'] }, catalog: [], live: { agents: {}, helpers: [], apps: {}, secrets: {}, systems: ['github', 'models'] }, factory: 'https://factory.example', actor: 'user:admin' });
  assert.match(renderPlan(kept), /Slack is not available yet: no fleet agent reads or answers there\. The choice is kept/);
  assert.match(JSON.stringify(kept.writes.find((w) => w.id === 'acme-cody')), /"slack"/);
  assert.equal(kept.items.some((i) => i.kind === 'credential' && /slack/.test(i.summary)), false, 'nobody is asked for a token that nothing would use');
  assert.equal(kept.items.some((i) => i.kind === 'system'), false, 'nobody is sent to add a system that nothing would use');
});
