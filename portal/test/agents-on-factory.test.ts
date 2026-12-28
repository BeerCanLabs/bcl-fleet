// Thanos and Tessa on a factory: their real command lines, through a stand-in for the factory's gateway with exactly the
// grants the install gives, to a real portal (docs/thanos-environments.md section 2, "On a factory").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { EpicReviewStore } from '../src/quality/epic-reviews.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { saveProductEnvironment } from '../src/setup/thanos-env.ts';
import { buildDefinition } from '../../installer/src/definition.ts';
import { callPortal } from '../../access/factory-addon.ts';
import type { Exec } from '../../thanos/src/exec.ts';
import { deployInTurn, turnStore } from '../../thanos/src/deploy-in-turn.ts';
import { setPreviewSettings } from '../../thanos/src/previews.ts';
import { openPortalState } from '../../thanos/src/portal-state.ts';
import { clearRecords, readDeployment, readEnvironment, readInfra, tessaSetupPath, writeDeployment, writeInfra, type DeploymentRecord } from '../../thanos/src/record.ts';
import { assertMayCreate } from '../../thanos/src/switch.ts';
import { isActive, type Turn } from '../../thanos/src/turns.ts';
import { jobFile } from '../../thanos/src/cicd-job.ts';
import { portalEnvironment } from '../../thanos/src/portal-state.ts';
import { factoryGateway, type Grants } from './factory-gateway.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const SHA = 'a'.repeat(40);
const ENV = { cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default', allowedFrom: ['203.0.113.7'] };
const grants: Grants = Object.fromEntries(buildDefinition({ commit: 'abcdef1' }).roles.map((r) => [`acme-${r.role}`, r.addons?.fleet?.actions ?? []]));
const NO_WAIT = { retryMs: [] };

async function factory() {
  const gateway = await factoryGateway({ grants });
  const registry = new InMemoryProductRegistry();
  for (const id of ['notes', 'shop']) await registry.register({ name: id, repos: [`acme/${id}`], techLead: 'user:boss', pm: 'user:boss', owner: 'user:boss', productId: id }, 5);
  const settings = new InMemoryAdminSettingsStore();
  const configs = new InMemoryConfigStore();
  const stateDir = mkdtempSync(join(tmpdir(), 'portal-state-'));
  await saveProductEnvironment(stateDir, 'notes', ENV);
  const server = createPortal({
    registry, configs, adminSettings: settings, apps: [], inspector: unconfiguredInspector, actor: () => 'tester', isAdmin: () => true, basePath: '/fleet',
    epicReviews: new EpicReviewStore(stateDir), fleetStateDir: stateDir, agentAssertions: gateway.assertions(), thanosExec: async () => { throw new Error('no cloud command was expected'); },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  gateway.state.portal = `http://127.0.0.1:${(server.address() as AddressInfo).port}/fleet`;
  return {
    gateway, settings, configs, stateDir, thanos: gateway.run('acme-thanos'), tessa: gateway.run('acme-tessa'),
    allow: (deploys: 'yes' | 'no') => settings.put({ thanos: { deploys } }, 'user:boss'),
    stop: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
    close: () => { server.closeAllConnections(); server.close(); gateway.close(); },
  };
}

/** A cloud where a stack is created and removed, and every call is written down. */
function fakeAws() {
  const bin = mkdtempSync(join(tmpdir(), 'fake-aws-'));
  const log = join(bin, 'calls.log');
  const stack = join(bin, 'stack');
  writeFileSync(join(bin, 'aws'), `#!/bin/bash
echo "$*" >> ${log}
case "$*" in
  "sts get-caller-identity"*) echo '{"Account":"123456789012","Arn":"arn:aws:iam::123456789012:role/thanos"}' ;;
  *"describe-stacks"*) if [ -f ${stack} ]; then echo '{"Stacks":[{"StackStatus":"CREATE_COMPLETE","Tags":[{"Key":"bcl:owner","Value":"notes/test"}]}]}'; else echo 'Stack does not exist' >&2; exit 254; fi ;;
  "cloudformation deploy"*) touch ${stack} ;;
  "cloudformation delete-stack"*) rm -f ${stack} ;;
  *"describe-stack-resources"*) echo '{"StackResources":[{"ResourceType":"AWS::RDS::DBInstance","LogicalResourceId":"Database","PhysicalResourceId":"db-1"}]}' ;;
  "s3api get-object"*) echo 'NoSuchKey' >&2; exit 254 ;;
  *) echo '{}' ;;
esac
`);
  chmodSync(join(bin, 'aws'), 0o755);
  return { path: `${bin}:${process.env.PATH}`, calls: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') };
}

function node(script: string, args: string[], env: Record<string, string>): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((done) => {
    const home = mkdtempSync(join(tmpdir(), 'agent-run-'));
    const child = spawn(process.execPath, [join(root, script), ...args], { cwd: home, env: { HOME: home, TMPDIR: home, PATH: process.env.PATH!, ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH } : {}), ...env } });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => done({ code, out, err }));
  });
}
const cli = (env: Record<string, string>, path: string, ...args: string[]) => node('thanos/cli.ts', [...args, '--product', 'notes'], { ...env, PATH: path });

const CREATES = [['apply'], ['deploy', '--sha', SHA], ['deploy', '--sha', SHA, '--take-turn'], ['preview', 'up', '--pr', '5', '--sha', SHA], ['cicd', '--create', '--repo', 'acme/notes']];

test('Thanos creates and removes an environment on a factory, and the portal has every step of it', async () => {
  const f = await factory();
  const aws = fakeAws();
  try {
    await f.allow('yes');
    const applied = await cli(f.thanos, aws.path, 'apply', '--allow-real-cloud');
    assert.equal(applied.code, 0, applied.err);
    const infra = (await readInfra(f.stateDir, 'notes', 'test'))!;
    assert.deepEqual([infra.status, infra.resources.length], ['ready', 1]);
    assert.ok(f.gateway.state.calls.filter((c) => c === 'acme-thanos PUT /api/agent/products/notes/infrastructure/test').length >= 2, 'said before it began and after it finished');
    // The next command starts from what the portal has, on a machine with nothing on it.
    const shown = await cli(f.thanos, aws.path, 'readiness');
    assert.match(shown.out, /Infrastructure created .* \(1 resources\)/);
    // Turned off while it exists: removing it still works.
    await f.allow('no');
    const gone = await cli(f.thanos, aws.path, 'destroy', '--allow-real-cloud');
    assert.equal(gone.code, 0, gone.err);
    assert.equal(await readInfra(f.stateDir, 'notes', 'test'), undefined);
    assert.ok(await readEnvironment(f.stateDir, 'notes'), 'the environment record is the admin\'s and stays');
  } finally { f.close(); }
});

test('off in the portal, or no answer from it, is off: nothing is created and no cloud is asked', async () => {
  const f = await factory();
  const aws = fakeAws();
  const refusedAll = async (says: RegExp, env = f.thanos) => {
    const all = await Promise.all(CREATES.map((args) => cli(env, aws.path, ...args, '--allow-real-cloud')));
    all.forEach((r, i) => {
      assert.equal(r.code, 1, CREATES[i]!.join(' '));
      assert.match(r.err, says, CREATES[i]!.join(' '));
      assert.ok(!r.err.includes(env.FACTORY_RUN_TOKEN), 'the run token is not shown');
    });
    assert.equal(aws.calls(), '');
  };
  try {
    await setPreviewSettings(f.stateDir, 'notes', { enabled: true });
    await refusedAll(/no fleet admin has said yet/);
    await f.allow('no');
    await refusedAll(/Thanos is not allowed to create and deploy/);
    await f.allow('yes');
    await f.configs.put('notes', { deploy: { enabled: false, environment: 'test' } }, 'user:boss');
    await refusedAll(/deploys are off for notes/);
    f.gateway.state.refuse = { status: 403, error: 'addon_not_granted' };
    await refusedAll(/refused, and nothing was changed: .*not granted the Product Portal/);
    f.gateway.state.refuse = { status: 403, error: 'isolated' };
    await refusedAll(/refused, and nothing was changed: .*isolated/);
    f.gateway.state.refuse = undefined;
    // A factory without the feature gives the run no address. Nothing is read from a folder instead.
    const { FACTORY_ADDON_FLEET_URL: _none, ...older } = f.thanos;
    await refusedAll(/needs a factory that supports agent calls to add-ons/, older as typeof f.thanos);
    const folder = await cli(f.thanos, aws.path, 'apply', '--allow-real-cloud', '--state-dir', f.stateDir);
    assert.match(folder.err, /reads his records from the Product Portal/);
    await f.stop();
    await refusedAll(/refused, and nothing was changed: .*could not reach the Product Portal/);
  } finally { f.close(); }
});

test('the portal says which GitHub App posts a product\'s CI/CD deploys once a job is recorded, and nothing before', async () => {
  const f = await factory();
  try {
    const ask = () => portalEnvironment('notes', { env: f.tessa, ...NO_WAIT });
    assert.equal((await ask()).deployApp, undefined);
    const dir = await openPortalState('notes', { env: f.thanos, ...NO_WAIT });
    const { sinkOf } = await import('../../thanos/src/results.ts');
    await sinkOf(dir)!.job({
      product: 'notes', environment: 'test', cloud: 'aws', job: 'bcl-notes-test-deploy', kind: 'codebuild-project', serviceIdentity: 'arn:aws:iam::123456789012:role/bcl-notes-test-codebuild', permissions: [], createdAt: new Date().toISOString(),
      githubApp: { appId: '4242', keySecret: 'thanos-gh-key' }, wake: { url: 'https://factory.example', agent: 'acme-thanos', secret: 'thanos-wake' },
    });
    assert.ok(existsSync(jobFile(f.stateDir, 'notes')), 'a job that can start Thanos is a record the portal keeps');
    assert.equal((await ask()).deployApp, '4242');
  } finally { f.close(); }
});

test('the answer is asked again right before a deploy, so turning it off during a wait counts', async () => {
  const f = await factory();
  try {
    await f.allow('yes');
    const dir = await openPortalState('notes', { env: f.thanos, ...NO_WAIT });
    const env = (await readEnvironment(dir, 'notes'))!;
    await assertMayCreate(dir, env);
    await f.allow('no');
    await assert.rejects(assertMayCreate(dir, env), /not allowed to create and deploy/);
    await f.allow('yes');
    f.gateway.state.refuse = { status: 503, error: 'paused' };
    await assert.rejects(assertMayCreate(dir, env), /refused, and nothing was changed: .*paused/);
    const never: Exec = async () => { throw new Error('the cloud was asked'); };
    await assert.rejects(deployInTurn({ stateDir: dir, env, sha: SHA, allowRealCloud: true }, { testMinutes: 1, waitMinutes: 1 }, never), /paused/);
  } finally { f.close(); }
});

const deployment = (over: Partial<DeploymentRecord> = {}): DeploymentRecord => ({
  product: 'notes', environment: 'test', cloud: 'aws', url: 'http://203.0.113.9:8080/', sha: SHA, pr: 7, deployedBy: 'thanos', via: 'codebuild', status: 'deployed', deployedAt: new Date().toISOString(), ...over,
});

test('neither agent can write what a fleet admin decides, and each result is checked before it is kept', async () => {
  const f = await factory();
  const as = (env: Record<string, string>) => ({ env, ...NO_WAIT });
  const refusal = async (p: Promise<unknown>) => p.then(() => 'accepted', (e: { status: number; code: string }) => `${e.status} ${e.code}`);
  const at = '/api/agent/products/notes';
  try {
    const before = readFileSync(join(f.stateDir, 'environments', 'notes.json'), 'utf8');
    for (const env of [f.thanos, f.tessa]) {
      for (const [method, path, body] of [
        ['PUT', `${at}/environment`, { ...ENV, account: '999999999999' }], ['PUT', '/portal-api/thanos-environments/notes', ENV],
        ['PUT', '/portal-api/fleet-settings', { thanos: { deploys: 'yes' } }], ['PUT', '/api/products/notes/config', {}],
      ] as const) assert.equal(await refusal(callPortal(method, path, body, as(env))), '403 addon_action_not_granted', path);
    }
    // The same without the factory's own check: the portal refuses too.
    f.gateway.state.grants = undefined;
    for (const env of [f.thanos, f.tessa]) {
      assert.match(await refusal(callPortal('PUT', `${at}/environment`, ENV, as(env))), /^404 not_found$/);
      assert.match(await refusal(callPortal('PUT', '/portal-api/fleet-settings', { thanos: { deploys: 'yes' } }, as(env))), /^403 agent_not_allowed$/);
    }
    assert.equal(await refusal(callPortal('PUT', `${at}/deployments/test`, deployment(), as(f.tessa))), '403 agent_not_allowed');
    assert.equal(await refusal(callPortal('POST', `${at}/turns/test/release`, { pr: 7, sha: SHA }, as(f.thanos))), '403 agent_not_allowed');
    assert.equal(readFileSync(join(f.stateDir, 'environments', 'notes.json'), 'utf8'), before);
    assert.equal((await f.settings.get()).thanos.deploys, '');

    const put = (path: string, body: unknown) => refusal(callPortal('PUT', path, body, as(f.thanos)));
    assert.equal(await put(`${at}/deployments/test`, deployment()), 'accepted');
    for (const [name, bad] of Object.entries({
      'another product': deployment({ product: 'shop' }), 'another environment': deployment({ environment: 'live' }), 'another cloud': deployment({ cloud: 'gcp' }),
      'a field it does not have': { ...deployment(), extra: 1 }, 'a file address': deployment({ url: 'file:///etc/passwd' }), 'a user name in the address': deployment({ url: 'http://someone@203.0.113.9/' }), 'no commit': deployment({ sha: 'x' }),
    })) assert.equal(await put(`${at}/deployments/test`, bad), '400 record_invalid', name);
    assert.equal(await put(`${at}/deployments/test`, deployment({ status: 'failed', reason: 'AKIA' + 'Q'.repeat(16) })), '400 secret_rejected');
    assert.equal(await put(`${at}/deployments/live`, deployment({ environment: 'live' })), '404 environment_not_found');
    assert.equal(await put(`${at}/deployments/pr-7`, deployment({ environment: 'pr-7' })), 'accepted');
    assert.match(await put(`${at}/deployments/..%2F..%2Fnotes`, deployment()), /^404 /);
    assert.equal(await put('/api/agent/products/shop/deployments/test', deployment({ product: 'shop' })), '409 environment_not_recorded');
    assert.equal(await put('/api/agent/products/none/deployments/test', deployment({ product: 'none' })), '404 product_not_found');
    assert.deepEqual(readdirSync(join(f.stateDir, 'environments')).sort(), ['notes', 'notes.json']);
    // What both may read holds references, not secrets.
    const seen = JSON.stringify(await callPortal('GET', `${at}/environment`, undefined, as(f.tessa)));
    assert.match(seen, /"credentialRef":"aws-default"/);
  } finally { f.close(); }
});

/** The state bucket, with the conditional writes the turns depend on. */
function bucket() {
  const kept = new Map<string, { body: string; version: number }>();
  const exec: Exec = async (_cmd, args) => {
    const ok = (stdout = '{}') => ({ code: 0, stdout, stderr: '', missing: false });
    const no = (stderr: string) => ({ code: 254, stdout: '', stderr, missing: false });
    const after = (n: string) => args[args.indexOf(n) + 1]!;
    const now = kept.get(after('--key'));
    if (args[1] === 'get-object') {
      if (!now) return no('NoSuchKey');
      writeFileSync(args[args.indexOf('--key') + 2]!, now.body);
      return ok(JSON.stringify({ ETag: String(now.version) }));
    }
    if (args[1] === 'put-object') {
      if (args.includes('--if-none-match') ? now : String(now?.version) !== after('--if-match')) return no('PreconditionFailed');
      kept.set(after('--key'), { body: readFileSync(after('--body'), 'utf8'), version: (now?.version ?? 0) + 1 });
      return ok();
    }
    return ok();
  };
  return { exec, turn: () => JSON.parse(kept.get('turns/test.json')!.body) as Turn };
}

test('Tessa says she is finished; Thanos frees the environment for that version, and for no later one', async () => {
  const f = await factory();
  const s3 = bucket();
  try {
    await f.allow('yes');
    const dir = await openPortalState('notes', { env: f.thanos, ...NO_WAIT });
    const env = (await readEnvironment(dir, 'notes'))!;
    const store = await turnStore({ stateDir: dir, env }, s3.exec);
    const turn = (takenAt: number, phase: Turn['phase'] = 'testing'): Turn => ({ id: 't', phase, holder: { pr: 7, sha: SHA }, takenAt: new Date(takenAt).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    assert.ok(await store.write(turn(Date.now() - 60_000), null));
    await writeDeployment(dir, deployment());
    const release = (sha: string) => callPortal<{ released: boolean; detail: string }>('POST', '/api/agent/products/notes/turns/test/release', { pr: 7, sha }, { env: f.tessa, ...NO_WAIT });
    assert.equal((await release('b'.repeat(40))).released, false, 'not the version that is up');
    assert.ok(isActive((await store.read<Turn>())!.value));
    assert.equal((await release(SHA)).released, true);
    assert.ok(!isActive((await store.read<Turn>())!.value));
    assert.equal(s3.turn().phase, 'ended', 'freed in the bucket, where the CI/CD job looks');
    // The same version deployed again after that has a turn of its own.
    const again = await store.read<Turn>();
    assert.ok(await store.write(turn(Date.now() + 1_000), again!.version));
    assert.ok(isActive((await store.read<Turn>())!.value));
    // The portal shows people the turn, and a portal that does not answer frees nothing.
    assert.match(readFileSync(join(f.stateDir, 'environments', 'notes', 'turns', 'test.json'), 'utf8'), /"phase": "testing"/);
    f.gateway.state.refuse = { status: 503, error: 'paused' };
    assert.ok(isActive((await store.read<Turn>())!.value));
  } finally { f.close(); }
});

test('a result that cannot be written back is an error Thanos reports, not something he forgets', async () => {
  const f = await factory();
  try {
    const dir = await openPortalState('notes', { env: f.thanos, ...NO_WAIT });
    await writeDeployment(dir, deployment());
    assert.equal((await readDeployment(f.stateDir, 'notes', 'test'))?.sha, SHA);
    f.gateway.state.refuse = { status: 502, error: 'upstream_unreachable' };
    const infra = { product: 'notes', environment: 'test', cloud: 'aws' as const, stack: 'database-website' as const, resources: [], appliedAt: '', status: 'applying' as const };
    await assert.rejects(writeInfra(dir, infra), /the state of the infrastructure \(applying\) could not be written to the Product Portal: .*could not reach/);
    await assert.rejects(clearRecords(dir, 'notes', 'test'), /could not be written to the Product Portal/);
    assert.ok(await readDeployment(f.stateDir, 'notes', 'test'), 'the portal still has what it had');
  } finally { f.close(); }
});

test('Tessa tests what the portal says is deployed, releases her turn there, and tests nothing when the portal does not answer', async () => {
  const f = await factory();
  const dir = mkdtempSync(join(tmpdir(), 'story-'));
  const story = join(root, 'qa', 'fixtures', 'story-notes.md');
  const tessa = (env: Record<string, string>) => node('qa/src/environment-cli.ts', ['--product', 'notes', '--story', story, '--repo', 'acme/notes', '--pr', '7', '--head-sha', SHA, '--out', join(dir, 'out')], env);
  try {
    let r = await tessa(f.tessa);
    assert.match(r.out, /no deployment by Thanos is recorded for notes\/test/);
    // A name that does not resolve: she asks for it, and says it does not answer.
    await writeDeployment(await openPortalState('notes', { env: f.thanos, ...NO_WAIT }), deployment({ url: 'http://app.prod.example.invalid/' }));
    r = await tessa(f.tessa);
    assert.equal(r.code, 1);
    assert.match(r.out, /the test environment http:\/\/app\.prod\.example\.invalid\/ does not answer/);
    assert.match(readFileSync(join(f.stateDir, 'environments', 'notes', 'released', 'test.json'), 'utf8'), new RegExp(SHA));
    f.gateway.state.refuse = { status: 403, error: 'addon_not_granted' };
    r = await tessa(f.tessa);
    assert.equal(r.code, 1);
    assert.match(r.out, /could not be read from the Product Portal: this agent is not granted the Product Portal/);
    f.gateway.state.refuse = undefined;
    // Another agent's run gets nowhere with her commands.
    f.gateway.state.grants = undefined;
    r = await tessa(f.gateway.run('acme-cody'));
    assert.match(r.out, /does not know this agent as one of the fleet's/);
    assert.ok(!(r.out + r.err).includes(f.tessa.FACTORY_RUN_TOKEN));
  } finally { f.close(); }
});

/** Runs one tool of a skill as the factory would, in an agent's run. */
function tool(skill: string, name: string, args: object, env: Record<string, string>): Promise<Record<string, any>> {
  return new Promise((done, fail) => {
    const module = skill.replaceAll('-', '_');
    const code = `import json, sys, ${module}\nargs = json.loads(sys.argv[2])\nprint(next(t for t in ${module}.tools() if t["name"] == sys.argv[1])["handler"](args, {}))`;
    const child = spawn('python3', ['-B', '-c', code, name, JSON.stringify(args)], { cwd: join(root, 'skills', skill), env: { PATH: process.env.PATH!, ...env } });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
    child.on('close', () => { try { done(JSON.parse(out) as Record<string, any>); } catch { fail(new Error(err || out)); } });
  });
}

test('Flo submits and starts small work and Archie sizes it, each with only its own part', async () => {
  const f = await factory();
  const flo = f.gateway.run('acme-flow');
  const archie = f.gateway.run('acme-archie');
  try {
    const { request } = await tool('triage', 'triage_submit', { repo: 'acme/notes', title: 'Fix the button' }, flo);
    assert.deepEqual([request.productId, request.status], ['notes', 'triaged']);
    const size = { id: request.id, scope: 'single-change', effort: 'hours', risk: 'low', rationale: 'one label' };
    // The factory does not grant it, and without that the portal refuses it as well.
    assert.equal((await tool('triage', 'triage_size_check', size, flo)).error, 'addon_action_not_granted');
    f.gateway.state.grants = undefined;
    assert.equal((await tool('triage', 'triage_size_check', size, flo)).error, 'agent_not_allowed');
    assert.equal((await tool('triage', 'triage_start', { id: request.id }, archie)).error, 'agent_not_allowed');
    f.gateway.state.grants = grants;
    assert.equal((await tool('triage', 'triage_size_check', size, archie)).request.status, 'sized');
    assert.equal((await tool('triage', 'triage_start', { id: request.id }, flo)).request.status, 'started');
    assert.equal((await tool('triage', 'triage_list', {}, flo)).requests.length, 1);
    assert.equal((await tool('triage', 'triage_get', { id: request.id }, archie)).request.status, 'started');
    f.gateway.state.refuse = { status: 503, error: 'paused' };
    assert.deepEqual(await tool('triage', 'triage_get', { id: request.id }, archie), { ok: false, error: 'paused', reason: 'The Product Portal is paused on the factory.' });
  } finally { f.close(); }
});

test('several jobs of Rev at the same time each keep their own record', async () => {
  const f = await factory();
  try {
    f.gateway.state.grants = grants;
    const epics = Array.from({ length: 12 }, (_, i) => i + 40);
    const hash = (epic: number) => String(epic).padStart(64, '0');
    const kept = await Promise.all(epics.map((epic) => callPortal('PUT', `/api/products/notes/epic-reviews/${epic}`, { outcome: 'send_back', text_sha256: hash(epic) }, { env: f.gateway.run('acme-rev'), ...NO_WAIT })));
    assert.deepEqual(kept.map((k) => [k.epic, k.text_sha256]), epics.map((epic) => [epic, hash(epic)]));
    const onDisk = new EpicReviewStore(f.stateDir);
    assert.deepEqual(epics.map((epic) => onDisk.get('notes', epic)?.text_sha256), epics.map(hash), 'also in the file');
  } finally { f.close(); }
});

test('several jobs of Tessa may record her setup at the same time', async () => {
  const f = await factory();
  try {
    f.gateway.state.grants = grants;
    const setup = (n: number) => ({ browser: 'chromium', installed: true, launches: true, version: `1.${n}`, checkedAt: '2026-12-28T00:00:00Z' });
    const answers = await Promise.all(Array.from({ length: 12 }, (_, n) => callPortal('PUT', '/api/agent/tessa-setup', setup(n), { env: f.tessa, ...NO_WAIT })));
    assert.deepEqual(answers.map((a) => a.recorded), Array(12).fill(true));
    const kept = JSON.parse(readFileSync(tessaSetupPath(f.stateDir), 'utf8')) as { version: string };
    assert.match(kept.version, /^1\.\d+$/);
  } finally { f.close(); }
});

test('only Rev records an epic review, and the portal keeps it as Rev\'s', async () => {
  const f = await factory();
  const review = { outcome: 'pass_to_approval', text_sha256: 'c'.repeat(64) };
  const path = '/api/products/notes/epic-reviews/40';
  try {
    for (const agent of ['flow', 'archie', 'tessa', 'thanos']) {
      f.gateway.state.grants = grants;
      await assert.rejects(callPortal('PUT', path, review, { env: f.gateway.run(`acme-${agent}`), ...NO_WAIT }), /not granted this Portal action/, agent);
      f.gateway.state.grants = undefined;
      await assert.rejects(callPortal('PUT', path, review, { env: f.gateway.run(`acme-${agent}`), ...NO_WAIT }), /does not let this agent do that/, agent);
    }
    f.gateway.state.grants = grants;
    const kept = await callPortal('PUT', path, { ...review, author: 'someone' }, { env: f.gateway.run('acme-rev'), ...NO_WAIT });
    assert.deepEqual([kept.outcome, kept.text_sha256, kept.author], [review.outcome, review.text_sha256, 'rev']);
  } finally { f.close(); }
});
