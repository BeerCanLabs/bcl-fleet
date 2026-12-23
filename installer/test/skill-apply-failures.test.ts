// Review of #183: which factory answers to skill registration and adoption are open steps, and which fail the install.
// Open steps: a skill not registered, not approved or retired on adoption; a registration the factory refuses on its
// side (403, 501). Everything else fails: the catalog read, the registration and the adoption answering 401 or 5xx, a
// package the factory's check refuses (422), an unknown agent, and a skill the fleet names but ships no package for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyFleet } from '../src/apply.ts';
import { runFleet } from '../src/command.ts';
import type { FleetPlan } from '../src/types.ts';
import { captureIo, tempHome, withFactory } from './helpers.ts';

const SKILL = { id: 'board-ops', version: '0.1.0' };
const PKG = Buffer.from('package');

function plan(): FleetPlan {
  return {
    version: 1, company: 'acme', factory: 'http://127.0.0.1', definition: { version: '0.1.0', commit: 'abcdef1' }, actor: 'user:admin',
    items: [], checks: [], humanSteps: [], secretRefs: [], approvals: [],
    writes: [
      { kind: 'skill-register', id: 'board-ops@0.1.0', skill: SKILL },
      { kind: 'skill-adopt', id: 'acme-flow', role: 'flow', skill: SKILL },
    ],
    nextApplied: { agents: {} },
    summary: { creates: 0, updates: 0, humanSteps: 0, blocked: false },
  };
}

type Answer = { status: number; body?: unknown };

/** Applies the two writes against scripted answers for the catalog read, the registration and the adoption. */
async function apply(answers: { read?: Answer; register?: Answer; adopt?: Answer }, pkg: Buffer | null = PKG) {
  const transport = {
    request: async (method: string, path: string) => {
      if (method === 'GET' && path.startsWith('/api/v1/skills/')) return { status: answers.read?.status ?? 404, body: answers.read?.body ?? { error: 'not_found' } };
      if (method === 'POST' && path === '/api/v1/registry/skills') return { status: answers.register?.status ?? 201, body: answers.register?.body ?? {} };
      if (method === 'POST' && path.endsWith('/skills')) return { status: answers.adopt?.status ?? 201, body: answers.adopt?.body ?? {} };
      return { status: 404, body: { error: 'not_found' } };
    },
  };
  return applyFleet({ plan: plan(), transport, skillPackage: () => pkg ?? undefined });
}

for (const status of [401, 403, 500, 503]) {
  test(`the catalog read answering ${status} fails the install`, async () => {
    const r = await apply({ read: { status, body: { error: 'nope' } } });
    assert.equal(r.status, 'failed');
    assert.match(r.reason!, new RegExp(`could not read skill board-ops 0\\.1\\.0 from the factory catalog \\(HTTP ${status}`));
  });
}

for (const status of [400, 401, 413, 415, 500]) {
  test(`a registration answered ${status} fails the install`, async () => {
    const r = await apply({ register: { status, body: { error: 'nope' } } });
    assert.equal(r.status, 'failed', JSON.stringify(r.steps));
    assert.match(r.reason!, new RegExp(`skill registration board-ops 0\\.1\\.0 failed \\(HTTP ${status}, nope\\)`));
  });
}

test('a package the factory\'s check refuses (422) fails the install and prints the factory\'s reasons', async () => {
  const r = await apply({ register: { status: 422, body: { error: 'skill_refused', reasons: ['package must contain tests outside vendor/ (A1, A2)', 'smoke: skill package must declare a smoke check (SK1, L4)'] } } });
  assert.equal(r.status, 'failed');
  assert.match(r.reason!, /HTTP 422, skill_refused\): package must contain tests outside vendor\/ \(A1, A2\); smoke: skill package must declare a smoke check/);
});

test('a 422 that says the version is already registered counts as registered', async () => {
  const r = await apply({ register: { status: 422, body: { error: 'skill_refused', reasons: ['version: board-ops@0.1.0 is already registered; versions are immutable, register a new version'] } } });
  assert.equal(r.steps[0]!.result, 'kept');
});

for (const status of [403, 501]) {
  test(`a registration the factory refuses on its side (${status}) is an open step`, async () => {
    const r = await apply({ register: { status, body: { error: 'refused' } }, adopt: { status: 404, body: { error: 'not_found', skillId: 'board-ops', version: '0.1.0' } } });
    assert.notEqual(r.status, 'failed', r.reason);
    assert.equal(r.steps[0]!.result, `refused (HTTP ${status}, refused)`);
    assert.equal(r.steps[1]!.result, 'refused (HTTP 404, not_found)');
  });
}

test('a skill the fleet names but ships no valid package for fails the install as a fleet defect', async () => {
  const r = await apply({}, null);
  assert.equal(r.status, 'failed');
  assert.match(r.reason!, /the fleet has no valid skill package for board-ops 0\.1\.0 .*fleet defect/);
});

for (const [status, body] of [
  [401, { error: 'unauthorized' }],
  [500, { error: 'internal' }],
  [404, { error: 'not_found' }],
  [400, { error: 'invalid_skill' }],
  [422, { error: 'invalid_holds' }],
  [409, { error: 'no_request' }],
] as const) {
  test(`an adoption answered ${status} ${body.error}${status === 404 ? ' (an unknown agent: the answer names no skill)' : ''} fails the install`, async () => {
    const r = await apply({ adopt: { status, body } });
    assert.equal(r.status, 'failed');
    assert.match(r.reason!, new RegExp(`skill adoption board-ops on acme-flow failed \\(HTTP ${status}, ${body.error}\\)`));
  });
}

for (const [status, body, result] of [
  [404, { error: 'not_found', skillId: 'board-ops', version: '0.1.0' }, 'refused (HTTP 404, not_found)'],
  [409, { error: 'skill_not_approved' }, 'refused (HTTP 409, skill_not_approved)'],
  [409, { error: 'skill_retired' }, 'refused (HTTP 409, skill_retired)'],
  [409, { error: 'already_adopted' }, 'kept'],
] as const) {
  test(`an adoption answered ${status} ${body.error} is ${result}`, async () => {
    const r = await apply({ adopt: { status, body } });
    assert.notEqual(r.status, 'failed', r.reason);
    assert.equal(r.steps[1]!.result, result);
  });
}

// The same through the command, against the test factory: exit 1, "Apply: failed".
for (const [what, matches] of [
  ['the catalog read', (m: string, p: string) => m === 'GET' && p.startsWith('/api/v1/skills/')],
  ['the registration', (m: string, p: string) => m === 'POST' && p === '/api/v1/registry/skills'],
  ['the adoption', (m: string, p: string) => m === 'POST' && /^\/api\/v1\/agents\/[^/]+\/skills$/.test(p)],
] as const) {
  for (const status of [401, 500]) {
    test(`factory fleet install: ${what} answering ${status} exits 1 with Apply: failed`, async () => {
      await withFactory({ answer: (m, p) => matches(m, p) ? { status, body: { error: status === 401 ? 'unauthorized' : 'internal' } } : undefined }, async (f) => {
        const io = captureIo();
        const code = await runFleet(['install', '--url', f.url, '--yes'], io.io, { env: { BCL_FLEET_HOME: tempHome(), FACTORY_TOKEN: 'test-token', BCL_INTENT_MAP_UPDATE: 'off' } });
        assert.equal(code, 1, io.stdout + io.stderr);
        assert.match(io.stdout + io.stderr, /Apply: failed/);
      });
    });
  }
}

test('factory fleet install: an adoption on an agent the factory does not know (404 naming no skill) exits 1', async () => {
  await withFactory({ answer: (m, p) => m === 'POST' && p === '/api/v1/agents/acme-flow/skills' ? { status: 404, body: { error: 'not_found' } } : undefined }, async (f) => {
    const io = captureIo();
    const code = await runFleet(['install', '--url', f.url, '--yes'], io.io, { env: { BCL_FLEET_HOME: tempHome(), FACTORY_TOKEN: 'test-token', BCL_INTENT_MAP_UPDATE: 'off' } });
    assert.equal(code, 1, io.stdout + io.stderr);
    assert.match(io.stdout + io.stderr, /skill adoption board-ops on acme-flow failed \(HTTP 404, not_found\)/);
  });
});
