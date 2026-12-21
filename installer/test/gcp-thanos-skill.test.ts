// GA gap 2: on a factory in GCP the install gives Thanos the cloud-neutral skill cloud-deploy, not the AWS-only aws-deploy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runFleet } from '../src/command.ts';
import { installFleet } from '../../fleet/install.ts';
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

function env() {
  const home = tempHome();
  return { BCL_FLEET_HOME: home, FACTORY_TOKEN: 'test-token', BCL_FACTORY_DEPLOYMENTS_DIR: `${home}/no-deployments` };
}

async function oneCommand(url: string, e: NodeJS.ProcessEnv) {
  const lines: string[] = [];
  const result = await installFleet({ factoryUrl: url, token: 'test-token', env: e, io: { say: (t) => lines.push(t), err: (t) => lines.push(t) } });
  return { code: result.code, out: lines.join('\n') };
}

const skillsOf = (f: { agents: Map<string, { skills: Array<{ id: string }> }> }, id: string) => f.agents.get(id)?.skills.map((s) => s.id) ?? [];

test('GCP: Thanos is given cloud-deploy and not aws-deploy; the other agents keep their skills', async () => {
  await withFactory({ cloudProviders: GCP }, async (f) => {
    const { out } = await oneCommand(f.url, env());
    assert.deepEqual(skillsOf(f, 'acme-thanos'), ['cloud-deploy']);
    assert.deepEqual(skillsOf(f, 'acme-tessa'), ['qa', 'qa-browser', 'qa-load']);
    assert.match(out, /Thanos skill: `cloud-deploy`/);
    assert.doesNotMatch(out, /aws-deploy, which targets AWS/);
  });
});

test('AWS: Thanos is still given aws-deploy', async () => {
  await withFactory({ cloudProviders: AWS }, async (f) => {
    const { out } = await oneCommand(f.url, env());
    assert.deepEqual(skillsOf(f, 'acme-thanos'), ['aws-deploy']);
    assert.doesNotMatch(out, /cloud-deploy/);
  });
});

test('cloud unknown: Thanos keeps aws-deploy and the report says how to choose', async () => {
  await withFactory({ cloudProvidersStatus: 503 }, async (f) => {
    const { out } = await oneCommand(f.url, env());
    assert.deepEqual(skillsOf(f, 'acme-thanos'), ['aws-deploy']);
    assert.match(out, /Thanos skill: `aws-deploy` \(the factory cloud is unknown/);
  });
});

test('GCP upgrade of an earlier install that gave Thanos aws-deploy: asks for cloud-deploy, removes nothing, and names the leftover aws-deploy', async () => {
  await withFactory({ cloudProvidersStatus: 503 }, async (f) => {
    const e = env();
    await oneCommand(f.url, e);
    assert.deepEqual(skillsOf(f, 'acme-thanos'), ['aws-deploy']);
    const io = captureIo();
    const code = await runFleet(['upgrade', '--url', f.url, '--yes', '--cloud', 'gcp'], io.io, { env: e, request: factoryRequest(f.url) });
    assert.notEqual(code, 1, io.stdout + io.stderr);
    assert.deepEqual(skillsOf(f, 'acme-thanos'), ['aws-deploy', 'cloud-deploy']);
    assert.match(io.stdout, /Thanos still has `aws-deploy` from an earlier install/);
    assert.equal(f.writes.filter((w) => w.method === 'DELETE').length, 0);
    const st = captureIo();
    await runFleet(['status', '--url', f.url, '--cloud', 'gcp'], st.io, { env: e, request: factoryRequest(f.url) });
    assert.match(st.stdout, /Thanos skill: `cloud-deploy`/);
    assert.match(st.stdout, /Thanos still has `aws-deploy`/);
  });
});

test('GCP: when the factory refuses to adopt cloud-deploy (not in its catalog), the install does not fail and reports the open step', async () => {
  await withFactory({ cloudProviders: GCP, refuseSkills: ['cloud-deploy'] }, async (f) => {
    const { code, out } = await oneCommand(f.url, env());
    assert.notEqual(code, 1, out);
    for (const r of ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos']) assert.ok(f.agents.has(`acme-${r}`), r);
    assert.match(out, /Open step: the factory refused the skill adoption on acme-thanos \(HTTP 404\)/);
    assert.deepEqual(skillsOf(f, 'acme-thanos'), []);
  });
});

test('GCP plan only lists cloud-deploy for Thanos and writes nothing', async () => {
  await withFactory({ cloudProviders: GCP }, async (f) => {
    const io = captureIo();
    await runFleet(['install', '--url', f.url, '--plan-only'], io.io, { env: env(), request: factoryRequest(f.url) });
    assert.match(io.stdout, /adopt cloud-deploy 0\.1\.0 on acme-thanos/);
    assert.doesNotMatch(io.stdout, /adopt aws-deploy/);
    assert.equal(f.agents.size, 0);
  });
});
