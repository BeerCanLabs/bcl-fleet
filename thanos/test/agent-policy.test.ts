// Changing one part of an agent's policy (access/agent-policy.ts), against a stand-in that replaces the whole policy and
// refuses an old revision, as the factory does.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allowCiJob, changePolicy, type CiJob, type Policy, type PolicyRequest } from '../../access/agent-policy.ts';

const JOB: CiJob = { repository: 'example-org/notes', workflow: 'fleet-thanos.yml', ref: 'main' };
function factory(policy: Policy, over: { between?: (p: Policy) => Policy; put?: number; get?: number } = {}) {
  const f = { policy, writes: 0, revision: 1 };
  let between = over.between;
  const request: PolicyRequest = async (method, _path, body) => {
    if (method === 'GET') {
      if (over.get) return { status: over.get, body: {} };
      const answer = { status: 200, body: { ...f.policy, revision: `p1:${f.revision}` } };
      if (between) { f.policy = between(f.policy); f.revision++; between = undefined; }
      return answer;
    }
    if (over.put) return { status: over.put, body: { error: 'refused' } };
    const { revision, ...rest } = body as Policy;
    if (revision !== `p1:${f.revision}`) return { status: 409, body: { error: 'policy_revision_conflict' } };
    f.policy = rest; f.revision++; f.writes++;
    return { status: 200, body: rest };
  };
  return { f, request };
}

test('only the named part changes, and a second time nothing is written', async () => {
  const { f, request } = factory({ routes: ['github'], env: { A: '1' }, workspace: { repositories: ['example-org/notes'] } });
  assert.deepEqual(await changePolicy(request, 'acme-thanos', allowCiJob(JOB)), { status: 'changed' });
  assert.deepEqual(f.policy, { routes: ['github'], env: { A: '1' }, workspace: { repositories: ['example-org/notes'] }, ciJobs: [JOB] });
  assert.deepEqual(await changePolicy(request, 'acme-thanos', allowCiJob(JOB)), { status: 'unchanged' });
  assert.equal(f.writes, 1);
});

test('what somebody else changed in between stays', async () => {
  const { f, request } = factory({ routes: ['github'] }, { between: (p) => ({ ...p, workspace: { repositories: ['example-org/shop'] } }) });
  assert.deepEqual(await changePolicy(request, 'acme-thanos', allowCiJob(JOB)), { status: 'changed' });
  assert.deepEqual(f.policy, { routes: ['github'], workspace: { repositories: ['example-org/shop'] }, ciJobs: [JOB] });
});

test('another branch replaces the entry of the same workflow; other products stay; the factory\'s limit is kept', () => {
  const other = { ...JOB, repository: 'example-org/shop' };
  assert.deepEqual(allowCiJob(JOB)({ ciJobs: [{ ...JOB, ref: 'old' }, other] }), { ciJobs: [other, JOB] });
  // The factory compares names without regard to case and refuses a list with the same job twice.
  const typed = { ...JOB, repository: JOB.repository.toUpperCase() };
  assert.equal(allowCiJob(JOB)({ ciJobs: [typed] }), undefined);
  assert.deepEqual(allowCiJob(JOB)({ ciJobs: [{ ...typed, ref: 'old' }] }), { ciJobs: [JOB] });
  const full = Array.from({ length: 1000 }, (_, i) => ({ ...JOB, repository: `example-org/p${i}` }));
  assert.throws(() => allowCiJob(JOB)({ ciJobs: full }), /1000 CI jobs/);
});

test('a person who may not is told apart from a factory that fails, and without a revision nothing is written', async () => {
  const status = async (over: Parameters<typeof factory>[1]) => (await changePolicy(factory({}, over).request, 'acme-thanos', allowCiJob(JOB))).status;
  assert.equal(await status({ put: 403 }), 'not-allowed');
  assert.equal(await status({ get: 403 }), 'not-allowed');
  assert.equal(await status({ get: 404 }), 'no-agent');
  assert.equal(await status({ put: 500 }), 'failed');
  assert.equal((await changePolicy(async () => null, 'x', allowCiJob(JOB))).status, 'failed');
  const old = await changePolicy(async (m) => (m === 'GET' ? { status: 200, body: { routes: [] } } : assert.fail('it wrote')), 'x', allowCiJob(JOB));
  assert.equal(old.status, 'failed');
});
