import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runFleet } from '../src/command.ts';
import { parseFleetArgs } from '../src/args.ts';
import { captureIo, sampleAnswers, tempHome, withFactory } from './helpers.ts';
import { requestBody } from '../src/factory.ts';
import { TEST_PORTAL_IMAGE } from './fake-factory.ts';

test('parse install, upgrade and status', () => {
  assert.equal(parseFleetArgs(['install', '--url', 'https://factory.example', '--yes']).command, 'install');
  assert.equal(parseFleetArgs(['upgrade', '--plan-only']).planOnly, true);
  assert.equal(parseFleetArgs(['status', '--verify', '--yes']).verify, true);
});

test('install refuses a person who may not admit agents', async () => {
  await withFactory({ allowAdmit: false }, async (factory) => {
    const cap = captureIo();
    const code = await runFleet(['install', '--url', factory.url, '--answers', writeAnswers(), '--yes'], cap.io, {
      env: { BCL_FLEET_HOME: tempHome() },
      request: async (method, path, body) => {
        const res = await fetch(`${factory.url}${path}`, {
          method, headers: { authorization: 'Bearer test-token', ...requestBody(body).headers },
          body: requestBody(body).body,
        });
        return { status: res.status, body: await res.json() };
      },
    });
    assert.equal(code, 1);
    assert.match(cap.stderr, /may not admit agents/);
    assert.equal(factory.writes.length, 0);
  });
});

test('install plans, applies through the factory API, parks on approvals, and a re-run is safe', async () => {
  await withFactory({}, async (factory) => {
    const home = tempHome();
    const answers = writeAnswers();
    const ctx = {
      env: { BCL_FLEET_HOME: home },
      request: factoryRequest(factory.url),
      waitRun: async (runId: string) => {
        const res = await fetch(`${factory.url}/api/v1/runs/${runId}`, { headers: { authorization: 'Bearer test-token' } });
        return await res.json() as Record<string, unknown>;
      },
    };
    const first = captureIo();
    const code = await runFleet(['install', '--url', factory.url, '--answers', answers, '--yes'], first.io, ctx);
    assert.equal(code, 4, first.stderr + first.stdout);
    assert.match(first.stdout, /Fleet plan/);
    assert.match(first.stdout, /Secret references/);
    assert.ok(factory.agents.has('acme-flow'));
    assert.ok(factory.agents.has('acme-cody'));
    assert.ok(factory.agents.has('acme-rev'));
    const writesAfterFirst = factory.writes.length;

    const second = captureIo();
    const again = await runFleet(['upgrade', '--url', factory.url, '--yes'], second.io, ctx);
    assert.equal(again, 4, second.stderr + second.stdout);
    const creates = factory.writes.filter((w) => w.method === 'POST' && w.path === '/api/v1/agents').length;
    assert.equal(creates, 6);
    assert.ok(factory.writes.length >= writesAfterFirst);

    for (const id of ['acme-flow', 'acme-cody', 'acme-rev', 'acme-archie', 'acme-tessa', 'acme-thanos']) {
      factory.grantApp(id, ['acme/web'], [`github-app-${id.slice(5)}-id`, `github-app-${id.slice(5)}-private-key`, 'discord-bot-token']);
    }
    // The install chooses no model; guided setup does. The fake stands in for that here.
    factory.chooseModels();
    const third = captureIo();
    // A complete setup includes the Portal at /fleet (map d11).
    const done = await runFleet(['upgrade', '--url', factory.url, '--yes', '--portal-image', TEST_PORTAL_IMAGE], third.io, ctx);
    assert.equal(done, 0, third.stderr + third.stdout);
    assert.match(third.stdout, /Verification passed/);
    assert.match(third.stdout, /Flow reached Rev and Cody/);
    assert.match(third.stdout, /completed review/);

    const status = captureIo();
    const st = await runFleet(['status', '--url', factory.url, '--json'], status.io, ctx);
    assert.equal(st, 0, status.stderr + status.stdout);
    const report = JSON.parse(status.stdout);
    assert.equal(report.status.healthy, true);
  });
});

test('standalone install discovers auth, signs in with a device code, and plans', async () => {
  await withFactory({}, async (factory) => {
    const cap = captureIo();
    // Interactive sign-in happens only on a terminal.
    const code = await runFleet(['install', '--url', factory.url, '--answers', writeAnswers(), '--auth', 'device', '--plan-only'], { ...cap.io, stdin: { isTTY: true } as never }, {
      env: { BCL_FLEET_HOME: tempHome() },
      pollMs: 10,
      authTimeoutMs: 5000,
    });
    assert.equal(code, 0, cap.stderr + cap.stdout);
    assert.match(cap.stderr, /Factory auth:/);
    assert.match(cap.stderr, /admit-agents check passed/);
    assert.match(cap.stdout, /Fleet plan/);
    assert.equal(factory.writes.length, 0);
  });
});

test('interactive install asks for the company, repos and chat surfaces, and nothing about models, budget or GitHub Apps', async () => {
  await withFactory({}, async (factory) => {
    const questions: string[] = [];
    const answers = ['acme', 'acme/web', 'discord'];
    const cap = captureIo();
    const code = await runFleet(['install', '--url', factory.url, '--plan-only'], cap.io, {
      env: { BCL_FLEET_HOME: tempHome() },
      request: factoryRequest(factory.url),
      prompts: {
        write: (t) => cap.io.stdout.write(t),
        question: async (q) => { questions.push(q); return answers.shift() ?? ''; },
      },
    });
    assert.equal(code, 0, cap.stderr + cap.stdout);
    assert.deepEqual(questions.map((q) => q.split(' (')[0]!.replace(/:.*$/, '')), ['Company slug', 'Target repos', 'Chat surfaces to enable']);
    assert.ok(!questions.some((q) => /model|budget|GitHub App/i.test(q)), questions.join('\n'));
    assert.doesNotMatch(cap.stdout, /Factory model catalog/);
    assert.equal(factory.writes.length, 0);
  });
});

test('source contains no Terraform or cloud credential commands', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const dir = new URL('../src/', import.meta.url);
  for (const name of readdirSync(dir)) {
    const text = readFileSync(new URL(name, dir), 'utf8');
    assert.equal(/terraform|aws login|gcloud auth|AWS_SECRET/.test(text), false, name);
  }
});

function writeAnswers(): string {
  const file = join(tempHome(), 'answers.json');
  writeFileSync(file, JSON.stringify(sampleAnswers));
  return file;
}

function factoryRequest(base: string) {
  return async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: 'Bearer test-token', accept: 'application/json', ...requestBody(body).headers },
      body: requestBody(body).body,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
}
