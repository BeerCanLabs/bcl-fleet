// access/standalone-broker.ts mints a token only with permissions its role may hold.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { StandaloneTokenBroker, type AppIdentityConfig } from '../../access/standalone-broker.ts';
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
    await b.tokenFor(identity, ['acme/web'], required);
  }
  for (const role of buildDefinition({ commit: 'abcdef1' }).roles) {
    const { workflows: _w, ...optional } = role.github!.optional as Record<string, 'read' | 'write'>;
    await b.tokenFor(role.identity, ['acme/web'], { ...role.github!.required, ...optional } as GitHubPermissions);
  }
});

test('no token has administration, not even when the instance gives an app more', async () => {
  for (const app of [{}, { maxPermissions: { administration: 'write', contents: 'write' } as GitHubPermissions }]) {
    for (const administration of ['read', 'write'] as const) {
      const { broker: b, calls } = broker(app);
      await assert.rejects(b.tokenFor('flow', ['acme/new'], { administration }), { code: 'permission_exceeds_grant' });
      await assert.rejects(b.tokenFor('flow', ['acme/new'], { contents: 'write', administration }), { code: 'permission_exceeds_grant' });
      assert.equal(calls.length, 0);
    }
  }
});

test('a permission or level above the role is refused before GitHub is asked', async () => {
  for (const [identity, permissions] of [
    ['cody', { administration: 'write' }], ['rev', { contents: 'write' }], ['tessa', { contents: 'write' }],
    ['thanos', { pull_requests: 'write' }], ['archie', { pull_requests: 'write' }], ['cody', { organization_projects: 'write' }],
    ['custom', { contents: 'read' }], ['flow', { secrets: 'write' }], ['flow', { contents: 'admin' }],
  ] as Array<[string, Record<string, string>]>) {
    const { broker: b, calls } = broker();
    await assert.rejects(b.tokenFor(identity, ['acme/web'], permissions as GitHubPermissions), { code: 'permission_exceeds_grant' }, `${identity} ${JSON.stringify(permissions)}`);
    assert.equal(calls.length, 0);
  }
});

test('an instance can give an app a ceiling of its own', async () => {
  await broker({ maxPermissions: { contents: 'write' } }).broker.tokenFor('custom', ['acme/web'], { contents: 'write' });
});
