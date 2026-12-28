// GA gap 4: the install, upgrade and status commands compare each fleet agent's GitHub App permissions with that
// agent's minimum (docs/it/install-path.md, "The install and status compare each GitHub App's permissions with the
// agent's minimum"). Local factory fake and fake tokens only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { runFleet } from '../src/command.ts';
import { installFleet } from '../../fleet/install.ts';
import { REQUIRED_PERMISSIONS } from '../../portal/src/github/identities.ts';
import { buildDefinition } from '../src/definition.ts';
import { tempHome, withFactory, captureIo } from './helpers.ts';
import type { FakeFactory } from './fake-factory.ts';
import { TEST_PORTAL_IMAGE } from './fake-factory.ts';

const ROLES = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'] as const;

function env(extra: Record<string, string> = {}) {
  const home = tempHome();
  return { BCL_FLEET_HOME: home, FACTORY_TOKEN: 'test-token', BCL_FACTORY_DEPLOYMENTS_DIR: join(home, 'no-deployments'), ...extra };
}

async function run(args: string[], e: NodeJS.ProcessEnv) {
  const io = captureIo();
  const code = await runFleet(args, io.io, { env: e });
  return { code, out: io.stdout + io.stderr };
}

async function oneCommand(url: string, e: NodeJS.ProcessEnv) {
  const lines: string[] = [];
  const result = await installFleet({ factoryUrl: url, token: 'test-token', env: e, fleet: { portalImage: TEST_PORTAL_IMAGE }, io: { say: (t) => lines.push(t), err: (t) => lines.push(t) } });
  return { code: result.code, out: lines.join('\n') };
}

/** Install the fleet, then give each agent its app, installed on acme/web with its minimum permissions. */
async function installed(f: FakeFactory, e: NodeJS.ProcessEnv) {
  const first = await oneCommand(f.url, e);
  assert.equal(first.code, 4, first.out);
  for (const r of ROLES) f.grantApp(`acme-${r}`, ['acme/web'], []);
  f.chooseModels();
}

function setPerms(f: FakeFactory, role: string, permissions: Record<string, string> | undefined) {
  const a = f.agents.get(`acme-${role}`)!;
  a.app = { installedRepos: ['acme/web'], permissions: permissions as Record<string, string> };
}

for (const shapes of [true, false]) {
  test(`status names each app's missing minimum permissions and exits 3 (real Keymaster shapes: ${shapes})`, async () => {
    await withFactory({ realKeymasterShapes: shapes }, async (f) => {
      const e = env();
      await installed(f, e);
      setPerms(f, 'thanos', { metadata: 'read', contents: 'read', pull_requests: 'read', issues: 'write', checks: 'read', statuses: 'read' });
      const st = await run(['status', '--url', f.url], e);
      assert.equal(st.code, 3, st.out);
      assert.match(st.out, /missing\s+acme-thanos: GitHub App is missing minimum permissions statuses:write, actions:write/);
      assert.match(st.out, /Not healthy: a GitHub App is missing minimum permissions/);
      assert.doesNotMatch(st.out, /\nHealthy\./);
      const js = await run(['status', '--url', f.url, '--json'], e);
      assert.equal(js.code, 3, js.out);
      const payload = JSON.parse(js.out.slice(js.out.indexOf('\n{') + 1, js.out.lastIndexOf('}') + 1));
      const thanos = payload.githubAppPermissions.find((c: { id: string }) => c.id === 'acme-thanos');
      assert.equal(thanos.state, 'missing');
      assert.deepEqual(thanos.missing, ['statuses:write', 'actions:write']);
    });
  });
}

test('status: apps with their minimum permissions meet it, and extra permissions are fine (exit 0)', async () => {
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    await installed(f, e);
    setPerms(f, 'archie', { ...REQUIRED_PERMISSIONS.archie, administration: 'write' });
    const st = await run(['status', '--url', f.url], e);
    assert.equal(st.code, 0, st.out);
    assert.match(st.out, /All configured GitHub Apps have their minimum permissions\./);
    assert.match(st.out, /\nHealthy\./);
  });
});

test('status: write satisfies read', async () => {
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    await installed(f, e);
    setPerms(f, 'thanos', { metadata: 'write', contents: 'write', pull_requests: 'write', issues: 'write', checks: 'write', statuses: 'write', actions: 'write' });
    const st = await run(['status', '--url', f.url], e);
    assert.equal(st.code, 0, st.out);
    assert.match(st.out, /ok\s+acme-thanos: GitHub App has its minimum permissions/);
  });
});

test('status: permissions the factory did not report are could not confirm, not missing, and do not change the exit code', async () => {
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    await installed(f, e);
    setPerms(f, 'rev', undefined);
    const st = await run(['status', '--url', f.url], e);
    assert.equal(st.code, 0, st.out);
    assert.match(st.out, /unknown\s+acme-rev: the factory did not report the GitHub App permissions, so they could not be confirmed/);
    assert.doesNotMatch(st.out, /acme-rev: GitHub App is missing/);
  });
});

test('status: an agent with no GitHub App configured keeps the create step and its permissions are not compared', async () => {
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    await installed(f, e);
    f.agents.get('acme-cody')!.app = undefined;
    const st = await run(['status', '--url', f.url], e);
    assert.equal(st.code, 0, st.out);
    assert.match(st.out, /none\s+acme-cody: no GitHub App is configured/);
  });
});

test('upgrade --plan-only and its --json report missing permissions as an open step, and write nothing', async () => {
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    await installed(f, e);
    setPerms(f, 'cody', { metadata: 'read', contents: 'read', pull_requests: 'write', issues: 'write' });
    const writes = f.writes.length;
    const plan = await run(['upgrade', '--url', f.url, '--plan-only'], e);
    assert.equal(plan.code, 0, plan.out);
    assert.match(plan.out, /missing\s+acme-cody: GitHub App is missing minimum permissions contents:write; open step for the person who manages acme-cody's GitHub App on GitHub/);
    const js = await run(['upgrade', '--url', f.url, '--plan-only', '--json'], e);
    const payload = JSON.parse(js.out.slice(js.out.indexOf('\n{') + 1, js.out.lastIndexOf('}') + 1));
    assert.equal(payload.githubAppPermissions.find((c: { id: string }) => c.id === 'acme-cody').state, 'missing');
    assert.equal(f.writes.length, writes);
  });
});

test('node fleet/cli.ts reports missing permissions and does not say setup checks passed', async () => {
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    await installed(f, e);
    setPerms(f, 'flow', { metadata: 'read' });
    const again = await oneCommand(f.url, e);
    assert.match(again.out, /GitHub App permissions/);
    assert.match(again.out, /acme-flow: GitHub App is missing minimum permissions/);
    assert.doesNotMatch(again.out, /Setup checks passed\./);
    assert.match(again.out, /Setup is not complete: a GitHub App is missing minimum permissions/);
  });
});

test('node fleet/cli.ts still says setup checks passed when every app has its minimum permissions', async () => {
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    await installed(f, e);
    const again = await oneCommand(f.url, e);
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /Setup checks passed\./);
  });
});

test('the minimum permissions used are the portal\'s minimum permissions for all six agents', async () => {
  const { checkAppPermissions } = await import('../src/app-permissions.ts');
  const { loadPublishedDefinition } = await import('../src/definition.ts');
  const definition = loadPublishedDefinition();
  for (const r of ROLES) {
    const apps: Record<string, { installedRepos: string[]; permissions: Record<string, string>; installationPermissions: Array<Record<string, string>> }> = {};
    for (const x of ROLES) apps[`acme-${x}`] = { installedRepos: [], permissions: {}, installationPermissions: [{ ...REQUIRED_PERMISSIONS[x] }] };
    const checks = checkAppPermissions(definition, 'acme', { agents: {}, helpers: [], apps, secrets: {} });
    assert.ok(checks.every((c) => c.state === 'meets-minimum'), `${r}: ${JSON.stringify(checks)}`);
    for (const key of Object.keys(REQUIRED_PERMISSIONS[r])) {
      const granted: Record<string, string> = { ...REQUIRED_PERMISSIONS[r] };
      delete granted[key];
      apps[`acme-${r}`] = { installedRepos: [], permissions: {}, installationPermissions: [granted] };
      const c = checkAppPermissions(definition, 'acme', { agents: {}, helpers: [], apps, secrets: {} }).find((x) => x.role === r)!;
      assert.equal(c.state, 'missing', `${r} without ${key}`);
    }
  }
});

test('Flo\'s app without Administration meets her minimum; with it, status says it is for setup only and how to remove it', async () => {
  assert.equal(REQUIRED_PERMISSIONS.flow.administration, undefined);
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    await installed(f, e);
    setPerms(f, 'flow', { ...REQUIRED_PERMISSIONS.flow, administration: 'write' });
    const held = await run(['status', '--url', f.url], e);
    assert.match(held.out, /acme-flow: GitHub App has its minimum permissions/);
    assert.match(held.out, /Flo's GitHub App also holds Administration \(write\), which she needs only while she sets up a repo\..*removes it on GitHub/);
    setPerms(f, 'flow', REQUIRED_PERMISSIONS.flow);
    const gone = await run(['status', '--url', f.url], e);
    assert.match(gone.out, /acme-flow: GitHub App has its minimum permissions/);
    assert.doesNotMatch(gone.out, /also holds Administration/);
    assert.equal(gone.code, held.code, 'it is a reminder, not a fault');
  });
});

test('Flo\'s app needs Workflows (write), and an app without it is told how GitHub adds it', async () => {
  assert.equal(REQUIRED_PERMISSIONS.flow.workflows, 'write');
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    await installed(f, e);
    const { workflows: _none, ...before } = REQUIRED_PERMISSIONS.flow;
    setPerms(f, 'flow', before);
    const st = await run(['status', '--url', f.url], e);
    assert.equal(st.code, 3, st.out);
    assert.match(st.out, /acme-flow: GitHub App is missing minimum permissions workflows:write/);
    assert.match(st.out, /adds it on GitHub under Permissions & events, and an owner of each organization that has the app then accepts the request/);
  });
});

test('Rev and Cody need Issues (write); apps from before it are named with who does what, and an install does not fail on it', async () => {
  const definition = buildDefinition({ commit: 'abcdef1' });
  for (const role of ['rev', 'cody'] as const) {
    assert.equal(REQUIRED_PERMISSIONS[role].issues, 'write');
    assert.equal(definition.roles.find((r) => r.role === role)!.github!.required.issues, 'write', 'the definition says the same');
  }
  assert.equal(REQUIRED_PERMISSIONS.rev.contents, 'read', 'Rev still cannot push');
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    await installed(f, e);
    const fine = await run(['upgrade', '--url', f.url, '--yes'], e);
    const { issues: _none, ...rev } = REQUIRED_PERMISSIONS.rev;
    setPerms(f, 'rev', rev);
    setPerms(f, 'cody', { ...REQUIRED_PERMISSIONS.cody, issues: 'read' });
    const up = await run(['upgrade', '--url', f.url, '--yes'], e);
    assert.equal(up.code, fine.code, up.out);
    for (const id of ['acme-rev', 'acme-cody']) assert.match(up.out, new RegExp(`${id}: GitHub App is missing minimum permissions issues:write; open step for the person who manages ${id}'s GitHub App on GitHub`));
    assert.match(up.out, /an owner of each organization that has the app then accepts the request in the organization's Settings, GitHub Apps\. Until then the app keeps the permissions it has/);
    assert.equal((await run(['status', '--url', f.url], e)).code, 3);
  });
});
