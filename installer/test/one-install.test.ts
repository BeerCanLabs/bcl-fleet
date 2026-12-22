import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { buildDefinition } from '../src/definition.ts';
import { checkFinley, chooseModel } from '../src/setup-checks.ts';
import { runFleet } from '../src/command.ts';
import { captureIo, tempHome, withFactory } from './helpers.ts';

const definition = buildDefinition({ version: '0.1.0', commit: 'abcdef1' });

test('definition lists the six fleet agents, all required, with fixed display names and no Finley', () => {
  assert.deepEqual(definition.roles.map((r) => r.name), [
    'Flow (Fleet Scrum Master)', 'Cody (Fleet Software Engineer)', 'Rev (Fleet Code Reviewer)',
    'Archie (Fleet Architect)', 'Tessa (Fleet QA Engineer)', 'Thanos (Fleet CloudOps)',
  ]);
  assert.ok(definition.roles.every((r) => r.required));
  assert.ok(!JSON.stringify(definition.roles).match(/finley|finops/i));
});

test('Thanos has his own GitHub App secret references and minimum permissions for deploy, watchdog and tickets', () => {
  const thanos = definition.roles.find((r) => r.role === 'thanos')!;
  assert.deepEqual(thanos.secretRefs.map((s) => s.name), ['github-app-thanos-id', 'github-app-thanos-private-key', 'AWS_ROLE', 'GCP']);
  assert.deepEqual(thanos.github?.required, {
    metadata: 'read', contents: 'read', pull_requests: 'read', issues: 'write', checks: 'read', statuses: 'write', actions: 'read',
  });
  assert.equal(thanos.github?.required.contents, 'read');
  assert.deepEqual(thanos.skills.map((s) => s.id), ['aws-deploy']);
  const tessa = definition.roles.find((r) => r.role === 'tessa')!;
  assert.deepEqual(tessa.skills.map((s) => s.id), ['qa', 'qa-browser', 'qa-load']);
});

test('model choice: keeps an approved current model, prefers the factory default, falls back to the first approved, reports none', () => {
  const catalog = [
    { id: 'a', approved: false },
    { id: 'b', approved: true },
    { id: 'c', approved: true },
  ];
  assert.equal(chooseModel({ catalog, current: 'c', defaultModel: 'b' }).model, 'c');
  assert.equal(chooseModel({ catalog, current: 'a', defaultModel: 'b' }).model, 'b');
  assert.equal(chooseModel({ catalog, defaultModel: 'a' }).model, 'b');
  assert.equal(chooseModel({ catalog }).model, 'b');
  assert.equal(chooseModel({ catalog, requested: 'zzz' }).model, undefined);
  const none = chooseModel({ catalog: [{ id: 'a', approved: false }] });
  assert.equal(none.model, undefined);
  assert.match(none.reason, /no approved model/);
});

test('Finley check reads the registry and never writes', async () => {
  const calls: string[] = [];
  const t = (rows: unknown, status = 200) => ({
    request: async (method: string) => { calls.push(method); return { status, body: rows }; },
  });
  assert.equal((await checkFinley(t([{ id: 'finley', houseStaff: true, state: 'IDLE' }]))).status, 'available');
  assert.equal((await checkFinley(t([]))).status, 'not-available');
  assert.equal((await checkFinley(t([{ id: 'finley' }]))).status, 'not-available');
  assert.equal((await checkFinley(t(null, 403))).status, 'unknown');
  assert.ok(calls.every((m) => m === 'GET'));
});

test('factory fleet status reports Chuck Finley availability', async () => {
  await withFactory({ registryExtra: [] }, async (factory) => {
    const ctx = {
      env: { BCL_FLEET_HOME: tempHome() },
      request: async (method: string, path: string, body?: unknown) => {
        const res = await fetch(`${factory.url}${path}`, {
          method, headers: { authorization: 'Bearer test-token', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : null };
      },
    };
    const inst = captureIo();
    const ic = await runFleet(['install', '--url', factory.url, '--yes'], inst.io, ctx);
    if (ic !== 4 && ic !== 0) console.error('INSTALL', ic, inst.stderr, inst.stdout);
    const cap = captureIo();
    const code = await runFleet(['status', '--url', factory.url, '--json'], cap.io, ctx);
    if (!cap.stdout.trim()) console.error('STDERR', cap.stderr);
    const payload = JSON.parse(cap.stdout);
    assert.equal(payload.setup.finley.status, 'not-available');
    assert.equal(code, 3);
  });
});

test('the retired Tessa install path prints the one command and exits 2', () => {
  const r = spawnSync(process.execPath, [new URL('../src/tessa-cli.ts', import.meta.url).pathname, 'tessa', 'install', '--url', 'http://127.0.0.1:1'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /retired/);
  assert.match(r.stderr, /node fleet\/cli\.ts <factory-url>/);
});

test('juror helper uses the factory helper contract: a prompt, no soul (the factory rejects soul with HTTP 400)', () => {
  const juror = definition.helpers[0]! as unknown as Record<string, unknown>;
  assert.equal(juror.id, 'juror');
  assert.equal(typeof juror.prompt, 'string');
  assert.ok(String(juror.prompt).trim().length > 0);
  assert.equal('soul' in juror, false);
  const allowed = new Set(['id', 'name', 'description', 'prompt', 'egress']);
  assert.deepEqual(Object.keys(juror).filter((k) => !allowed.has(k)), []);
});
