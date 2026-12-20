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
  const live = {
    agents: {
      'acme-flow': { record: { id: 'acme-flow' }, policy: { routes: ['github', 'models', 'discord'], wakeAgents: ['acme-cody', 'acme-rev'], subagents: [], env: { SDLC_FLEET_CONFIG: JSON.stringify({ repos: { 'acme/web': {} }, agents: { flow: 'acme-flow', cody: 'acme-cody', rev: 'acme-rev' }, chatSurfaces: ['discord'] }) } }, models: { currentModel: 'model-economy', models: ['model-economy'] }, skills: definition.roles.find((r) => r.role === 'flow')!.skills },
      'acme-cody': { record: { id: 'acme-cody' }, policy: { routes: ['github', 'models', 'discord'], wakeAgents: [], subagents: [], env: { SDLC_FLEET_CONFIG: JSON.stringify({ repos: { 'acme/web': {} }, agents: { flow: 'acme-flow', cody: 'acme-cody', rev: 'acme-rev' }, chatSurfaces: ['discord'] }) } }, models: { currentModel: 'model-standard', models: ['model-standard'] }, skills: definition.roles.find((r) => r.role === 'cody')!.skills },
      'acme-rev': { record: { id: 'acme-rev' }, policy: { routes: ['github', 'models', 'discord'], wakeAgents: [], subagents: ['acme-juror'], env: { SDLC_FLEET_CONFIG: JSON.stringify({ repos: { 'acme/web': {} }, agents: { flow: 'acme-flow', cody: 'acme-cody', rev: 'acme-rev' }, chatSurfaces: ['discord'] }), SDLC_JUROR_ID: 'acme-juror' } }, models: { currentModel: 'model-standard', models: ['model-standard'] }, skills: definition.roles.find((r) => r.role === 'rev')!.skills },
    },
    helpers: ['acme-juror'],
    apps: {
      'acme-flow': { installedRepos: ['acme/web'], permissions: {} },
      'acme-cody': { installedRepos: ['acme/web'], permissions: {} },
      'acme-rev': { installedRepos: ['acme/web'], permissions: {} },
    },
    secrets: {
      'acme-flow': ['github-app-flow-id', 'github-app-flow-private-key', 'discord-bot-token'],
      'acme-cody': ['github-app-cody-id', 'github-app-cody-private-key', 'discord-bot-token'],
      'acme-rev': ['github-app-rev-id', 'github-app-rev-private-key', 'discord-bot-token'],
    },
  };
  const plan = planFleet({ definition, answers, catalog, live, factory: 'https://factory.example', actor: 'user:admin' });
  assert.equal(plan.writes.filter((w) => w.kind !== 'skill-adopt').length, 0);
  assert.equal(plan.humanSteps.length, 0);
});
