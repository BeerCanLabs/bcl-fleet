import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDefinition } from '../src/definition.ts';
import { planFleet, renderPlan } from '../src/plan.ts';
import { parseAnswers } from '../src/prompts.ts';
import { SecretRejectedError } from '../src/secrets.ts';
import { sampleAnswers } from './helpers.ts';

const definition = buildDefinition({ version: '0.1.0', commit: 'abcdef1' });
const catalog = [
  { id: 'model-economy', tier: 'economy' as const, approved: true },
  { id: 'model-standard', tier: 'standard' as const, approved: true },
];
const emptyLive = { agents: {}, helpers: [], apps: {}, secrets: {} };

test('plan lists agents, secret references and approvals before any write', () => {
  const plan = planFleet({
    definition, answers: parseAnswers(sampleAnswers), catalog, live: emptyLive,
    factory: 'https://factory.example', actor: 'user:admin',
  });
  assert.ok(plan.items.some((i) => i.op === 'create' && i.id === 'acme-flow'));
  assert.ok(plan.secretRefs.some((s) => s.name === 'github-app-flow-private-key' && s.present === false));
  assert.ok(plan.approvals.some((a) => a.kind === 'github-app'));
  assert.ok(plan.approvals.some((a) => a.kind === 'credential'));
  const text = renderPlan(plan);
  assert.match(text, /Secret references/);
  assert.match(text, /Approvals needed/);
  assert.equal(text.includes('BEGIN'), false);
});

test('answers that contain a secret are refused', () => {
  assert.throws(() => parseAnswers({ ...sampleAnswers, company: 'acme', models: { flow: 'ghp_abcdefghijklmnopqrstuvwxyz012345' } }), SecretRejectedError);
});

test('a second plan over applied state writes no agent or policy changes', () => {
  const answers = parseAnswers(sampleAnswers);
  const six = Object.fromEntries(definition.roles.map((r) => [r.role, `acme-${r.role}`]));
  const cfg = JSON.stringify({ repos: { 'acme/web': {} }, agents: six, chatSurfaces: ['discord'] });
  const agents: Record<string, unknown> = {};
  const apps: Record<string, unknown> = {};
  const secrets: Record<string, string[]> = {};
  for (const role of definition.roles) {
    const id = `acme-${role.role}`;
    const wake = role.wakeAgents.map((r) => `acme-${r}`);
    const env: Record<string, string> = {};
    if (role.env.includes('SDLC_FLEET_CONFIG')) env.SDLC_FLEET_CONFIG = cfg;
    if (role.env.includes('SDLC_JUROR_ID')) env.SDLC_JUROR_ID = 'acme-juror';
    const model = role.role === 'flow' ? 'model-economy' : 'model-standard';
    agents[id] = {
      record: { id, name: role.name },
      policy: { routes: [...role.routes, 'discord'], wakeAgents: wake, subagents: role.subagents.map((h) => `acme-${h}`), env },
      models: { currentModel: model, models: [model] },
      skills: role.skills,
    };
    apps[id] = { installedRepos: ['acme/web'], permissions: {} };
    secrets[id] = [`github-app-${role.role}-id`, `github-app-${role.role}-private-key`, 'discord-bot-token'];
  }
  const live = { agents, helpers: ['acme-juror'], apps, secrets } as unknown as Parameters<typeof planFleet>[0]['live'];
  const plan = planFleet({ definition, answers, catalog, live, factory: 'https://factory.example', actor: 'user:admin' });
  assert.equal(plan.writes.filter((w) => w.kind !== 'skill-adopt').length, 0, JSON.stringify(plan.writes));
  assert.equal(plan.humanSteps.length, 0, JSON.stringify(plan.humanSteps));
});

test('the juror helper Rev starts is created, also when the factory already has a helper named plain "juror"', () => {
  for (const [helpers, made] of [[[], ['acme-juror']], [['juror'], ['acme-juror']], [['juror', 'acme-juror'], []]] as const) {
    const live = { agents: {}, helpers, apps: {}, secrets: {} } as unknown as Parameters<typeof planFleet>[0]['live'];
    const plan = planFleet({ definition, answers: parseAnswers(sampleAnswers), catalog, live, factory: 'https://factory.example', actor: 'user:admin' });
    assert.deepEqual(plan.writes.filter((w) => w.kind === 'helper-create').map((w) => w.id), made, `with ${helpers.join(', ') || 'none'}`);
    const rev = plan.writes.find((w) => w.id === 'acme-rev' && JSON.stringify(w).includes('SDLC_JUROR_ID'));
    assert.match(JSON.stringify(rev), /"SDLC_JUROR_ID":"acme-juror"/);
  }
});

test('a system an agent needs and the factory does not have is named, with who cannot reach it', () => {
  const planWith = (systems?: string[]) => planFleet({
    definition, answers: parseAnswers(sampleAnswers), catalog, live: { ...emptyLive, ...(systems ? { systems } : {}) }, factory: 'https://factory.example', actor: 'user:admin',
  });
  const missing = planWith(['models']);
  assert.deepEqual(missing.humanSteps.filter((s) => s.kind === 'system').map((s) => [s.id, s.approver]), [['github', 'factory admin'], ['discord', 'factory admin']]);
  assert.match(renderPlan(missing), /the factory does not list the system github; add it and have it approved, unless acme-flow, acme-cody, acme-rev[^\n]* already reach it by a route/);
  assert.ok(missing.writes.some((w) => w.id === 'acme-cody' && JSON.stringify(w).includes('"github"')), 'the route is given all the same, so it works once the system is there');
  assert.match(renderPlan(planWith(['github', 'models'])), /does not list the system discord;/, 'the chat system the company chose');
  const there = planWith(['github', 'models', 'discord']);
  assert.equal(there.items.some((i) => i.kind === 'system'), false);
  assert.equal(there.checks.some((c) => c.id === 'systems'), false);
  assert.match(planWith().checks.find((c) => c.id === 'systems')!.detail, /could not confirm that the factory has the systems github/);
});

test('an intent map newer than the copy at hand is kept, and an older one is replaced', () => {
  const adopts = (version: string) => {
    const live = { ...emptyLive, agents: { 'acme-archie': { record: { id: 'acme-archie', name: 'Archie' }, policy: { routes: [], wakeAgents: [], subagents: [], env: {} }, models: { currentModel: 'model-standard', models: ['model-standard'] }, skills: [{ id: 'intent-map', version }] } } } as unknown as Parameters<typeof planFleet>[0]['live'];
    const plan = planFleet({ definition, answers: parseAnswers(sampleAnswers), catalog, live, factory: 'https://factory.example', actor: 'user:admin' });
    return plan.items.filter((i) => i.kind === 'skill-adoption' && i.id === 'acme-archie' && i.summary.startsWith('adopt intent-map')).length;
  };
  assert.equal(adopts('3.0.0'), 1);
  assert.equal(adopts('3.20990101.1'), 0);
});
