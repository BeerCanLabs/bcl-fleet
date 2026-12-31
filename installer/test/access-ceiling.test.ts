// access/standalone-broker.ts mints a token only with permissions its role may hold.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { StandaloneTokenBroker, type AppIdentityConfig } from '../../access/standalone-broker.ts';
import { StandaloneRepoCreator } from '../../access/create-repo.ts';
import type { GitHubFetch } from '../../access/http.ts';
import type { GitHubPermissions } from '../../access/interface.ts';
import { REQUIRED_PERMISSIONS } from '../../portal/src/github/identities.ts';
import { buildDefinition } from '../src/definition.ts';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

function broker(app: Partial<AppIdentityConfig> = {}) {
  const calls: string[] = [];
  const fetchFn: GitHubFetch = async (url) => {
    calls.push(url);
    const minting = url.endsWith('/access_tokens');
    return { ok: true, status: minting ? 201 : 200, json: async () => (minting ? { token: 't', expires_at: '' } : { id: 1 }) };
  };
  const apps = Object.fromEntries(['flow', 'cody', 'rev', 'archie', 'tessa', 'thanos', 'uxDesigner', 'custom'].map((i) => [i, { appId: '1', privateKeySecret: 'k', ...app }]));
  return { calls, broker: new StandaloneTokenBroker(apps, { get: async () => pem }, { productForRepo: async () => ({ productId: 'p' }) }, fetchFn) };
}

test('each role may ask for its minimum permissions and what the fleet definition gives it', async () => {
  const b = broker().broker;
  for (const [identity, required] of Object.entries(REQUIRED_PERMISSIONS)) {
    const { administration, ...working } = required;
    await b.tokenFor(identity, ['acme/web'], working);
    if (administration) await b.tokenForOrg(identity, 'acme', { administration });
  }
  for (const role of buildDefinition({ commit: 'abcdef1' }).roles) {
    const { workflows: _w, ...optional } = role.github!.optional as Record<string, 'read' | 'write'>;
    const { administration, ...working } = { ...role.github!.required, ...optional };
    await b.tokenFor(role.identity, ['acme/web'], working as GitHubPermissions);
    if (administration) await b.tokenForOrg(role.identity, 'acme', { administration } as GitHubPermissions);
  }
});

test('only the token that creates a repo has the administration right, and it ends right after', async () => {
  // A stand-in GitHub that knows what each token may do.
  const live = new Map<string, Record<string, string>>();
  const seen: string[] = [];
  let next = 0;
  const gh = (created: number): GitHubFetch => async (url, init) => {
    const path = new URL(url).pathname;
    const reply = (status: number, body: unknown = null) => ({ ok: status < 300, status, json: async () => body });
    if (path.endsWith('/installation')) return reply(200, { id: 1 });
    if (path.endsWith('/access_tokens')) {
      const token = `tok-${++next}`;
      live.set(token, JSON.parse(init.body!).permissions);
      return reply(201, { token, expires_at: '' });
    }
    const token = init.headers.authorization!.replace('Bearer ', '');
    if (!live.has(token)) return reply(401);
    seen.push(`${init.method} ${path}`);
    if (path === '/installation/token') { live.delete(token); return reply(204); }
    if (path === '/orgs/acme/repos') return reply(live.get(token)!.administration === 'write' ? created : 403, { full_name: 'acme/new', message: 'x' });
    return reply(404);
  };
  const flo = (fetchFn: GitHubFetch, app: Partial<AppIdentityConfig> = {}) =>
    new StandaloneTokenBroker({ flow: { appId: '1', privateKeySecret: 'k', ...app } }, { get: async () => pem }, { productForRepo: async () => ({ productId: 'p' }) }, fetchFn);
  const admin = () => [...live.values()].filter((p) => p.administration);

  for (const status of [201, 500]) {
    seen.length = 0;
    const fetchFn = gh(status);
    const make = new StandaloneRepoCreator(flo(fetchFn), fetchFn, 'https://api.github.test').createOrgRepo('flow', { org: 'acme', name: 'new', visibility: 'private' });
    if (status === 201) assert.equal((await make).fullName, 'acme/new'); else await assert.rejects(make, { code: 'github_failed' });
    assert.deepEqual(seen, ['GET /repos/acme/new', 'POST /orgs/acme/repos', 'DELETE /installation/token'], 'the token that made the repo is ended, whether or not it worked');
    assert.deepEqual(admin(), []);
  }
  await assert.rejects(flo(gh(201)).tokenForOrg('flow', 'acme', { administration: 'write', contents: 'write' }), { code: 'permission_exceeds_grant' }, 'administration comes alone');
  // Afterwards no token for the repo has it, not even when the instance gives Flo's app more.
  const all = REQUIRED_PERMISSIONS.flow;
  const { administration: held, ...working } = all;
  assert.equal(held, 'write');
  for (const b of [flo(gh(201)), flo(gh(201), { maxPermissions: all })]) {
    for (const administration of ['read', 'write'] as const) await assert.rejects(b.tokenFor('flow', ['acme/new'], { administration }), { code: 'permission_exceeds_grant' });
    await assert.rejects(b.tokenFor('flow', ['acme/new'], all), { code: 'permission_exceeds_grant' });
    const work = await b.tokenFor('flow', ['acme/new'], working);
    assert.equal(work.permissions.administration, undefined);
  }
  assert.deepEqual(admin(), []);
});

test('a repo is still made when GitHub does not answer the end of the token', async () => {
  const fetchFn: GitHubFetch = async (url, init) => {
    if (init.method === 'DELETE') throw new TypeError('fetch failed');
    const create = init.method === 'POST';
    return { ok: create, status: create ? 201 : 404, json: async () => ({ full_name: 'acme/new' }) };
  };
  const made = await new StandaloneRepoCreator({ tokenForOrg: async () => ({ token: 't' }) } as never, fetchFn).createOrgRepo('flow', { org: 'acme', name: 'new', visibility: 'private' });
  assert.equal(made.fullName, 'acme/new');
});

test('a permission or level above the role is refused before GitHub is asked', async () => {
  for (const [identity, permissions] of [
    ['cody', { administration: 'write' }], ['rev', { contents: 'write' }], ['tessa', { contents: 'write' }],
    ['thanos', { pull_requests: 'write' }], ['archie', { pull_requests: 'write' }], ['cody', { organization_projects: 'write' }],
    ['custom', { contents: 'read' }], ['flow', { secrets: 'write' }], ['flow', { contents: 'admin' }],
  ] as Array<[string, Record<string, string>]>) {
    const { broker: b, calls } = broker();
    await assert.rejects(b.tokenFor(identity, ['acme/web'], permissions as GitHubPermissions), { code: 'permission_exceeds_grant' }, `${identity} ${JSON.stringify(permissions)}`);
    await assert.rejects(b.tokenForOrg(identity, 'acme', permissions as GitHubPermissions), { code: 'permission_exceeds_grant' });
    assert.equal(calls.length, 0);
  }
});

test('an instance can give an app a ceiling of its own', async () => {
  await broker({ maxPermissions: { contents: 'write' } }).broker.tokenFor('custom', ['acme/web'], { contents: 'write' });
});
