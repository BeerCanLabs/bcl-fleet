import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDefinition } from '../src/definition.ts';
import { httpTransport } from '../src/factory.ts';
import { verifyFleet } from '../src/verify.ts';
import { parseAnswers } from '../src/prompts.ts';
import { sampleAnswers, withFactory } from './helpers.ts';

test('verification wakes agents, checks Flow reach, and completes a smoke review', async () => {
  await withFactory({}, async (factory) => {
    for (const id of ['acme-flow', 'acme-cody', 'acme-rev']) {
      factory.agents.set(id, { id, policy: {}, models: { models: [] }, skills: [], credentials: [] });
    }
    const report = await verifyFleet({
      transport: httpTransport(factory.url, 'test-token'),
      definition: buildDefinition({ commit: 'abcdef1' }),
      answers: parseAnswers(sampleAnswers),
      timeoutSeconds: 2,
    });
    assert.equal(report.status, 'passed');
    assert.ok(report.checks.some((c) => c.id === 'reach' && c.status === 'pass'));
    assert.ok(report.checks.some((c) => c.id === 'smoke' && c.status === 'pass'));
  });
});

test('verification fails when an agent does not wake', async () => {
  await withFactory({ verifyOk: false }, async (factory) => {
    factory.agents.set('acme-flow', { id: 'acme-flow', policy: {}, models: { models: [] }, skills: [], credentials: [] });
    const report = await verifyFleet({
      transport: httpTransport(factory.url, 'test-token'),
      definition: buildDefinition({ commit: 'abcdef1' }),
      answers: parseAnswers(sampleAnswers),
      timeoutSeconds: 2,
    });
    assert.equal(report.status, 'failed');
  });
});
