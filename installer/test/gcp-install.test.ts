// GCP install (#107): cloud detection, secret store by reference, factory Keymaster names and response shapes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runFleet } from '../src/command.ts';
import { installFleet } from '../../fleet/install.ts';
import { factoryGithubAppSecretNames, referenceNames } from '../src/cloud.ts';
import { tempHome, withFactory, captureIo } from './helpers.ts';

function factoryRequest(base: string) {
  return async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method, headers: { authorization: 'Bearer test-token', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
}

const GCP = [
  { id: 'vertex', cloud: 'gcp', native: true, configured: true },
  { id: 'bedrock', cloud: 'aws', native: false, configured: false },
];
const AWS = [
  { id: 'bedrock', cloud: 'aws', native: true, configured: true },
  { id: 'vertex', cloud: 'gcp', native: false, configured: false },
];

function env(extra: Record<string, string> = {}) {
  const home = tempHome();
  return { BCL_FLEET_HOME: home, FACTORY_TOKEN: 'test-token', BCL_FACTORY_DEPLOYMENTS_DIR: join(home, 'no-deployments'), ...extra };
}

async function oneCommand(url: string, e: NodeJS.ProcessEnv) {
  const lines: string[] = [];
  const result = await installFleet({ factoryUrl: url, token: 'test-token', env: e, io: { say: (t) => lines.push(t), err: (t) => lines.push(t) } });
  return { code: result.code, out: lines.join('\n') };
}

test('factory GitHub App secret names follow the factory rule', () => {
  assert.deepEqual(factoryGithubAppSecretNames('acme-flow'), { id: 'GITHUB_APP_ACME_FLOW_ID', privateKey: 'GITHUB_APP_ACME_FLOW_PRIVATE_KEY' });
  assert.deepEqual(referenceNames('github-app-rev-private-key', 'acme-rev'), ['github-app-rev-private-key', 'GITHUB_APP_ACME_REV_PRIVATE_KEY']);
  assert.deepEqual(referenceNames('discord-bot-token', 'acme-flow'), ['discord-bot-token']);
});

test('one command on a factory in GCP: installs the six and reports GCP and Secret Manager', async () => {
  await withFactory({ cloudProviders: GCP }, async (f) => {
    const { out } = await oneCommand(f.url, env());
    assert.match(out, /Factory cloud: GCP \(reported by the factory/);
    assert.match(out, /GCP Secret Manager, behind the factory Keymaster/);
    assert.match(out, /Thanos skill: `cloud-deploy`/);
    assert.deepEqual(f.agents.get('acme-thanos')?.skills.map((s) => s.id), ['cloud-deploy']);
    for (const r of ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos']) assert.ok(f.agents.has(`acme-${r}`), r);
    assert.equal(f.writes.filter((w) => w.path.includes('keymaster')).length, 0);
  });
});

test('one command on a factory in AWS reports AWS Secrets Manager', async () => {
  await withFactory({ cloudProviders: AWS }, async (f) => {
    const { out } = await oneCommand(f.url, env());
    assert.match(out, /Factory cloud: AWS/);
    assert.match(out, /AWS Secrets Manager/);
    assert.doesNotMatch(out, /aws-deploy, which targets AWS/);
  });
});

test('cloud unknown when nothing reports it; install still runs', async () => {
  await withFactory({ cloudProvidersStatus: 503 }, async (f) => {
    const { out } = await oneCommand(f.url, env());
    assert.match(out, /Factory cloud: unknown/);
    assert.match(out, /could not be read \(HTTP 503\)/);
    assert.equal(f.agents.size, 6);
  });
});

test('cloud from a local factory installer deployment record when the factory does not say', async () => {
  await withFactory({}, async (f) => {
    const e = env();
    const dir = e.BCL_FACTORY_DEPLOYMENTS_DIR!;
    mkdirSync(dir, { recursive: true });
    const host = new URL(f.url).host;
    writeFileSync(join(dir, 'gcp-test.json'), JSON.stringify({ deployment_id: 'gcp-test', cloud: 'gcp', network: { api_hostname: host } }));
    const { out } = await oneCommand(f.url, e);
    assert.match(out, /Factory cloud: GCP \(local factory installer deployment record gcp-test\)/);
  });
});

test('factory fleet install --cloud gcp is used when nothing else says, and refused when not aws or gcp', async () => {
  await withFactory({}, async (f) => {
    const io = captureIo();
    await runFleet(['install', '--url', f.url, '--yes', '--cloud', 'gcp'], io.io, { env: env(), request: factoryRequest(f.url) });
    assert.match(io.stdout, /Factory cloud: GCP \(given with --cloud\)/);
  });
  await withFactory({}, async (f) => {
    const io = captureIo();
    const code = await runFleet(['install', '--url', f.url, '--yes', '--cloud', 'azure'], io.io, { env: env(), request: factoryRequest(f.url) });
    assert.equal(code, 2);
    assert.match(io.stderr, /--cloud is aws or gcp/);
    assert.equal(f.agents.size, 0);
  });
});

test('--cloud that disagrees with the factory is reported; the factory answer is used', async () => {
  await withFactory({ cloudProviders: GCP }, async (f) => {
    const io = captureIo();
    await runFleet(['install', '--url', f.url, '--yes', '--cloud', 'aws'], io.io, { env: env(), request: factoryRequest(f.url) });
    assert.match(io.stdout, /Factory cloud: GCP/);
    assert.match(io.stdout, /--cloud aws was given, but the factory reports gcp/);
  });
});

test('real Keymaster shapes: GitHub App references stored under the factory names count as present; missing status does not', async () => {
  await withFactory({ cloudProviders: GCP, realKeymasterShapes: true }, async (f) => {
    const e = env();
    await oneCommand(f.url, e);
    const flow = f.agents.get('acme-flow')!;
    flow.credentials = ['GITHUB_APP_ACME_FLOW_ID', 'GITHUB_APP_ACME_FLOW_PRIVATE_KEY'];
    flow.app = { installedRepos: ['acme/web'], permissions: {} };
    const cody = f.agents.get('acme-cody')!;
    cody.missingCredentials = ['GITHUB_APP_ACME_CODY_ID', 'GITHUB_APP_ACME_CODY_PRIVATE_KEY'];
    const io = captureIo();
    await runFleet(['upgrade', '--url', f.url, '--plan-only', '--json'], io.io, { env: e, request: factoryRequest(f.url) });
    const plan = JSON.parse(io.stdout).plan as { secretRefs: Array<{ agentId: string; name: string; present: boolean }>; items: Array<{ kind: string; id: string }> };
    const ref = (id: string, name: string) => plan.secretRefs.find((s) => s.agentId === id && s.name === name);
    assert.equal(ref('acme-flow', 'github-app-flow-id')?.present, true);
    assert.equal(ref('acme-flow', 'github-app-flow-private-key')?.present, true);
    assert.equal(ref('acme-cody', 'github-app-cody-id')?.present, false);
    assert.ok(plan.items.some((i) => i.kind === 'github-app' && i.id === 'acme-cody'), 'Cody app not created');
    assert.ok(!plan.items.some((i) => i.kind === 'github-app' && i.id === 'acme-flow'), 'Flow app created');
    const st = captureIo();
    await runFleet(['status', '--url', f.url, '--json'], st.io, { env: e, request: factoryRequest(f.url) });
    const status = JSON.parse(st.stdout);
    assert.equal(status.cloud.cloud, 'gcp');
    assert.ok(status.status.apps.find((a: { id: string }) => a.id === 'acme-flow').installedRepos.includes('acme/web'));
  });
});

// Review #119.
test('review #119: --cloud is used when the factory does not say, even if a local deployment record names another cloud', async () => {
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    const dir = e.BCL_FACTORY_DEPLOYMENTS_DIR!;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'rec.json'), JSON.stringify({ deployment_id: 'rec', cloud: 'aws', network: { api_hostname: new URL(f.url).host } }));
    const io = captureIo();
    await runFleet(['install', '--url', f.url, '--yes', '--cloud', 'gcp'], io.io, { env: e, request: factoryRequest(f.url) });
    assert.match(io.stdout, /Factory cloud: GCP \(given with --cloud\)/);
    assert.match(io.stdout, /deployment record rec says aws, but --cloud gcp was given/);
    const st = captureIo();
    await runFleet(['status', '--url', f.url, '--json'], st.io, { env: e, request: factoryRequest(f.url) });
    assert.equal(JSON.parse(st.stdout).cloud.cloud, 'aws', 'without --cloud the record is used');
  });
});

test('review #119: a configured GitHub App counts its id and private key references as present, though the credentials list omits them', async () => {
  await withFactory({ cloudProviders: GCP, realKeymasterShapes: true }, async (f) => {
    const e = env();
    await oneCommand(f.url, e);
    // Real factory: the credentials list holds declared credentials only; GitHub App secrets are not declared.
    f.agents.get('acme-flow')!.app = { installedRepos: ['acme/web'], permissions: {} };
    const io = captureIo();
    await runFleet(['upgrade', '--url', f.url, '--plan-only', '--json'], io.io, { env: e, request: factoryRequest(f.url) });
    const plan = JSON.parse(io.stdout).plan as { secretRefs: Array<{ agentId: string; name: string; present: boolean }>; items: Array<{ kind: string; id: string; detail?: { name?: string } }> };
    const ref = (id: string, name: string) => plan.secretRefs.find((s) => s.agentId === id && s.name === name);
    assert.equal(ref('acme-flow', 'github-app-flow-id')?.present, true);
    assert.equal(ref('acme-flow', 'github-app-flow-private-key')?.present, true);
    assert.equal(ref('acme-cody', 'github-app-cody-id')?.present, false);
    assert.ok(!plan.items.some((i) => i.kind === 'credential' && i.id === 'acme-flow'), 'no store step for Flow');
    assert.ok(plan.items.some((i) => i.kind === 'credential' && i.id === 'acme-cody'), 'store step for Cody');
  });
});
