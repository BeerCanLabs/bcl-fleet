import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runFleet } from '../src/command.ts';
import { captureIo, tempHome, withFactory } from './helpers.ts';
import type { FakeFactory } from './fake-factory.ts';
import { requestBody } from '../src/factory.ts';

const SIX = ['acme-flow', 'acme-cody', 'acme-rev', 'acme-archie', 'acme-tessa', 'acme-thanos'];

function ctxFor(factory: FakeFactory, env: Record<string, string>) {
  return {
    env,
    request: async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${factory.url}${path}`, {
        method, headers: { authorization: 'Bearer test-token', ...requestBody(body).headers },
        body: requestBody(body).body,
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    },
  };
}

async function installed(factory: FakeFactory) {
  const ctx = ctxFor(factory, { BCL_FLEET_HOME: tempHome() });
  const io = captureIo();
  await runFleet(['install', '--url', factory.url, '--yes'], io.io, ctx);
  // The install chooses no model; guided setup does. The fake stands in for that here.
  factory.chooseModels();
  return ctx;
}

const wakes = (factory: FakeFactory) => factory.requests.filter((r) => r.path.endsWith('/wake'));

test('factory fleet status reports each of the six agents\' state and model, and wakes no agent', async () => {
  await withFactory({}, async (factory) => {
    const ctx = await installed(factory);
    factory.agents.get('acme-rev')!.state = 'PAUSED';
    factory.agents.get('acme-thanos')!.state = 'ERROR';
    factory.requests.length = 0;

    const cap = captureIo();
    const code = await runFleet(['status', '--url', factory.url], cap.io, ctx);
    assert.match(cap.stdout, /acme-flow\s+state SLEEPING\s+model \S+/);
    assert.match(cap.stdout, /attention\s+Rev \(Fleet Code Reviewer\)\s+acme-rev\s+state PAUSED/);
    assert.match(cap.stdout, /attention\s+Thanos \(Fleet CloudOps\)\s+acme-thanos\s+state ERROR/);
    assert.match(cap.stdout, /Not confirmed:/);
    assert.equal(code, 3);
    assert.equal(wakes(factory).length, 0, JSON.stringify(wakes(factory)));
    assert.ok(factory.requests.every((r) => r.method === 'GET'), 'status made a non-GET request');
    assert.ok(factory.requests.some((r) => r.path === '/api/v1/registry/agents'));

    for (const id of ['acme-rev', 'acme-thanos']) factory.agents.get(id)!.state = 'SLEEPING';
    const ok = captureIo();
    const okCode = await runFleet(['status', '--url', factory.url, '--json'], ok.io, ctx);
    const payload = JSON.parse(ok.stdout);
    assert.deepEqual(payload.agentsRunning.agents.map((a: { id: string }) => a.id), SIX);
    assert.ok(payload.agentsRunning.agents.every((a: { state: string; result: string; model?: string }) => a.state === 'SLEEPING' && a.result === 'ok' && a.model));
    assert.equal(payload.agentsRunning.allOk, true);
    assert.equal(okCode, 0, ok.stdout);
    assert.equal(wakes(factory).length, 0);
  });
});

test('factory fleet status reports an agent with no model, a missing agent, and an unapproved model', async () => {
  await withFactory({}, async (factory) => {
    const ctx = await installed(factory);
    const cody = factory.agents.get('acme-cody')!;
    cody.models = { models: [] };
    delete cody.policy.currentModel;
    factory.agents.delete('acme-tessa');
    factory.agents.get('acme-archie')!.models.currentModel = 'model-gone';
    const cap = captureIo();
    const code = await runFleet(['status', '--url', factory.url, '--json'], cap.io, ctx);
    const by = Object.fromEntries(JSON.parse(cap.stdout).agentsRunning.agents.map((a: { id: string }) => [a.id, a])) as Record<string, { result: string; reason: string }>;
    assert.equal(by['acme-cody']!.result, 'attention');
    assert.match(by['acme-cody']!.reason, /no model/);
    assert.equal(by['acme-tessa']!.result, 'missing');
    assert.equal(by['acme-archie']!.result, 'attention');
    assert.match(by['acme-archie']!.reason, /not an approved model/);
    assert.equal(code, 3);
    assert.equal(wakes(factory).length, 0);
  });
});
