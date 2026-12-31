// Cody may work in exactly the repositories of the products (docs/it/install-path.md, "Cody's workspace"). The stand-in
// keeps the policy rules of agent-factory PR 1456 (packages/contract/src/workspace.ts); no real factory is asked.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allowWorkspace, PACKAGE_SITES, readWorkspace } from '../../access/workspace-policy.ts';
import type { Policy, PolicyRequest } from '../../access/agent-policy.ts';

const SYSTEMS = [{ id: 'github', status: 'approved' }, { id: 'github-git', status: 'approved' }];
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/** What the factory says is wrong with a workspace setting. */
function issue(v: unknown): string | undefined {
  const w = v as { repositories?: unknown[]; packageSites?: unknown[] };
  for (const k of Object.keys(w)) if (k !== 'repositories' && k !== 'packageSites') return `unknown workspace field ${k}`;
  if (!Array.isArray(w.repositories) || w.repositories.length > 50) return 'workspace.repositories must list at most 50 repositories'; // none since a team can bring its own
  if (!w.repositories.every((r) => typeof r === 'string' && REPOSITORY.test(r))) return 'not valid; use owner/name';
  if (new Set(w.repositories.map((r) => String(r).toLowerCase())).size !== w.repositories.length) return 'workspace.repositories lists a repository twice';
  return undefined;
}

function factory(policy: Policy, over: { systems?: unknown[]; put?: { status: number; error: string }; get?: number; between?: Policy } = {}) {
  const f = { policy, revision: 1, writes: 0 };
  let between = over.between;
  const request: PolicyRequest = async (method, path, body) => {
    if (path === '/api/v1/systems') return { status: 200, body: { systems: over.systems ?? SYSTEMS } };
    if (method === 'GET') {
      if (over.get) return { status: over.get, body: {} };
      const answer = { status: 200, body: { ...f.policy, revision: `p1:${f.revision}` } };
      if (between) { f.policy = { ...f.policy, ...between }; f.revision++; between = undefined; }
      return answer;
    }
    if (over.put) return { status: over.put.status, body: { error: over.put.error } };
    const { revision, ...rest } = body as Policy;
    if (revision !== `p1:${f.revision}`) return { status: 409, body: { error: 'policy_revision_conflict' } };
    const bad = issue(rest.workspace);
    if (bad) return { status: 400, body: { error: bad } };
    f.policy = rest; f.revision++; f.writes++;
    return { status: 200, body: rest };
  };
  return { f, request, read: (path: string) => request('GET', path) };
}

test('a product\'s repos are added once, beside what is there, and the rest of the policy stays', async () => {
  const { f, request, read } = factory({ routes: ['github'], teams: ['acme-fleet'] });
  const before = await readWorkspace(read, 'acme-cody', ['acme/web', 'acme/api']);
  assert.deepEqual([before.state, before.missing], ['missing', ['acme/web', 'acme/api']]);
  assert.match(before.detail, /workspace\.repositories \["acme\/web","acme\/api"\]/, 'an admin gets the exact values');
  assert.equal((await allowWorkspace(request, 'acme-cody', ['acme/web', 'acme/api'])).state, 'ready');
  assert.deepEqual(f.policy, { routes: ['github'], teams: ['acme-fleet'], workspace: { repositories: ['acme/web', 'acme/api'], packageSites: PACKAGE_SITES } });
  assert.equal((await allowWorkspace(request, 'acme-cody', ['Acme/Web'])).state, 'ready', 'GitHub ignores case');
  assert.equal(f.writes, 1);
  assert.equal((await readWorkspace(read, 'acme-cody', ['acme/web', 'ACME/api'])).state, 'ready');
  assert.equal((await allowWorkspace(request, 'acme-cody', ['acme/new', 'ACME/New'])).state, 'ready', 'one repo named twice is added once');
  assert.deepEqual((f.policy.workspace as { repositories: string[] }).repositories, ['acme/web', 'acme/api', 'ACME/New']);
});

test('an admin\'s own package sites stay, also none; what somebody adds in between stays', async () => {
  const own = factory({ workspace: { repositories: ['acme/web'], packageSites: [] } });
  await allowWorkspace(own.request, 'acme-cody', ['acme/api']);
  assert.deepEqual(own.f.policy.workspace, { repositories: ['acme/web', 'acme/api'], packageSites: [] });
  const busy = factory({}, { between: { workspace: { repositories: ['acme/other'], packageSites: ['pypi.org'] } } });
  await allowWorkspace(busy.request, 'acme-cody', ['acme/web']);
  assert.deepEqual(busy.f.policy.workspace, { repositories: ['acme/other', 'acme/web'], packageSites: ['pypi.org'] });
});

test('an agent gets an empty workspace, and the text says so without naming repos', async () => {
  const { request } = factory({});
  assert.deepEqual([(await allowWorkspace(request, 'acme-cody', [])).detail, (await allowWorkspace(request, 'acme-cody', [])).detail], ['acme-cody has a workspace now', 'acme-cody has a workspace']);
  assert.match((await allowWorkspace(factory({}, { put: { status: 403, error: 'forbidden' } }).request, 'acme-cody', [])).detail, /can also give it one on the factory: in the policy of acme-cody, workspace \{"repositories": \[\]\}$/);
});

test('a name the factory does not take does not keep the other repos out', async () => {
  const { f, request } = factory({});
  const got = await allowWorkspace(request, 'acme-cody', ['acme/web', 'acme/old.git']);
  assert.deepEqual([got.state, got.missing, (f.policy.workspace as { repositories: string[] }).repositories], ['unknown', ['acme/old.git'], ['acme/web']]);
  assert.match(got.detail, /does not take the name acme\/old\.git; the other repos are allowed/);
});

test('what stands in the way is said in words a person can act on', async () => {
  const state = async (over: Parameters<typeof factory>[1], policy: Policy = {}) => allowWorkspace(factory(policy, over).request, 'acme-cody', ['acme/web']);
  const refused = await state({ put: { status: 403, error: 'forbidden' } });
  assert.equal(refused.state, 'not-allowed');
  assert.match(refused.detail, /A factory admin, who holds policy\.set, can also add it on the factory: in the policy of acme-cody, workspace\.repositories \["acme\/web"\]/);
  assert.equal((await state({ get: 403 })).state, 'not-allowed');
  assert.equal((await state({ put: { status: 400, error: 'unknown policy field workspace' } })).state, 'factory-too-old');
  assert.match((await state({ put: { status: 422, error: 'workspace_not_configured' } })).detail, /no workspace image/);
  assert.equal((await state({ put: { status: 500, error: 'x' } })).state, 'unknown');
  const full = Array.from({ length: 50 }, (_, i) => `acme/r${i}`);
  assert.equal((await state({}, { workspace: { repositories: full } })).state, 'full');
  assert.equal((await allowWorkspace(async () => { throw new Error('down'); }, 'acme-cody', ['acme/web'])).state, 'unknown');
  const none = await readWorkspace(factory({}, { systems: [{ id: 'github', status: 'approved' }, { id: 'github-git', status: 'proposed' }] }).read, 'acme-cody', ['acme/web']);
  assert.equal(none.state, 'no-git-system');
  assert.match(none.detail, /runs factory connector add github-actions; an older one has to be updated first/);
  assert.equal((await readWorkspace(factory({}, { get: 500 }).read, 'acme-cody', ['acme/web'])).state, 'unknown');
});
