import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FleetIdentity, GitHubPermissions, TokenBroker } from '../../access/interface.ts';
import { identitiesFor, installLinks, missingPermissions, REQUIRED_PERMISSIONS } from '../src/github/identities.ts';
import { validateRepos, type InstallationInspector } from '../src/github/validate.ts';
import { StandaloneInstallationInspector } from '../src/github/adapters/standalone.ts';
import { FactoryInstallationInspector } from '../src/github/adapters/factory.ts';

const apps = [
  { identity: 'flow', appSlug: 'acme-fleet-flow' },
  { identity: 'cody', appSlug: 'acme-fleet-cody' },
  { identity: 'rev', appSlug: 'acme-fleet-rev' },
];

test('one install link per identity; archie and tessa only when enabled', () => {
  const links = installLinks(apps, identitiesFor([]), (id) => `nonce-${id}`);
  assert.equal(links.length, 3);
  assert.equal((links[0] as { url: string }).url, 'https://github.com/apps/acme-fleet-flow/installations/new?state=nonce-flow');
  const withArchie = installLinks(apps, identitiesFor(['archie']), () => 'n');
  assert.equal(withArchie.at(-1)?.identity, 'archie');
  assert.ok('error' in (withArchie.at(-1) ?? {}));
  const withTessa = identitiesFor(['tessa']);
  assert.equal(withTessa.at(-1), 'tessa');
  assert.equal(REQUIRED_PERMISSIONS.tessa.pull_requests, 'write');
});

test('UX Designer identity is absent unless configured; permissions cannot merge or deploy', () => {
  assert.deepEqual(identitiesFor([]), ['flow', 'cody', 'rev']);
  assert.equal(identitiesFor([], false).includes('uxDesigner'), false);
  assert.equal(identitiesFor([], true).at(-1), 'uxDesigner');
  const p = REQUIRED_PERMISSIONS.uxDesigner;
  assert.equal(p.contents, 'read');
  assert.equal(p.issues, 'write');
  assert.equal(p.pull_requests, 'write');
  assert.equal(p.actions, undefined);
  assert.notEqual(p.contents, 'write');
});

test('write satisfies read; missing permissions listed', () => {
  assert.deepEqual(missingPermissions({ contents: 'read' }, { contents: 'write' }), []);
  assert.deepEqual(missingPermissions({ contents: 'write', issues: 'read' }, { contents: 'read' }), ['contents:write', 'issues:read']);
});

class FakeInspector implements InstallationInspector {
  private readonly grants: Partial<Record<string, GitHubPermissions | null>>;
  private readonly probeOk: boolean;
  constructor(grants: Partial<Record<string, GitHubPermissions | null>>, probeOk = true) { this.grants = grants; this.probeOk = probeOk; }
  async installation(id: FleetIdentity) {
    const g = this.grants[id];
    return g ? { installed: true as const, permissions: g } : { installed: false as const };
  }
  async probe() { return this.probeOk ? { ok: true as const } : { ok: false as const, reason: '404' }; }
}

test('green check per identity', async () => {
  const insp = new FakeInspector({ flow: REQUIRED_PERMISSIONS.flow, cody: { metadata: 'read', contents: 'read' }, rev: null });
  const [r] = await validateRepos(insp, identitiesFor([]), ['example-org/widget-shop']);
  assert.equal(r?.allGreen, false);
  assert.deepEqual(r?.identities.map((s) => s.state), ['validated', 'failed', 'not-installed']);
  const all = new FakeInspector({ flow: REQUIRED_PERMISSIONS.flow, cody: REQUIRED_PERMISSIONS.cody, rev: REQUIRED_PERMISSIONS.rev });
  assert.equal((await validateRepos(all, identitiesFor([]), ['a/b']))[0]?.allGreen, true);
  const probeFails = new FakeInspector({ flow: REQUIRED_PERMISSIONS.flow, cody: REQUIRED_PERMISSIONS.cody, rev: REQUIRED_PERMISSIONS.rev }, false);
  assert.match(JSON.stringify(await validateRepos(probeFails, ['rev'], ['a/b'])), /probe failed/);
});

test('standalone adapter probes with a metadata:read token scoped to one repo', async () => {
  const calls: Array<{ repos: string[]; perms: GitHubPermissions }> = [];
  const broker: TokenBroker = {
    async tokenFor(_id, repos, perms) { calls.push({ repos, perms }); return { token: 'in-memory-only', expiresAt: '', repos, permissions: perms }; },
    async tokenForOrg() { throw new Error('probe must not mint an org token'); },
  };
  const insp = new StandaloneInstallationInspector(
    { repoInstallation: async () => ({ permissions: REQUIRED_PERMISSIONS.rev, suspended_at: null }) },
    broker,
    async () => ({ ok: true, status: 200 }),
  );
  const [r] = await validateRepos(insp, ['rev'], ['a/b']);
  assert.equal(r?.allGreen, true);
  assert.deepEqual(calls, [{ repos: ['a/b'], perms: { metadata: 'read' } }]);
});

test('factory adapter delegates to the gatekeeper', async () => {
  const insp = new FactoryInstallationInspector({
    installationFor: async () => ({ permissions: REQUIRED_PERMISSIONS.cody, suspended: true }),
    probeRepo: async () => ({ status: 200 }),
  });
  assert.match(JSON.stringify(await validateRepos(insp, ['cody'], ['a/b'])), /suspended/);
});
