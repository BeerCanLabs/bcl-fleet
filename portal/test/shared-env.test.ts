// One cloud for every product (docs/thanos-environments.md section 2, "The fleet's cloud"): a product without a record of its own
// gets the fleet's when an agent first asks, through a stand-in for the factory's gateway to a real portal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { FLEET_TEST_PRODUCT_ID as FLEET, productEnvironmentView, saveProductEnvironment } from '../src/setup/thanos-env.ts';
import { ensureEnvironment, productCloud, sharedMark } from '../src/setup/shared-env.ts';
import { buildDefinition } from '../../installer/src/definition.ts';
import { callPortal } from '../../access/factory-addon.ts';
import { jobFile } from '../../thanos/src/cicd-job.ts';
import { clearRecords, deploymentPath, environmentPath, namesOf, readEnvironment, writeInfra, writeJson, type InfraRecord } from '../../thanos/src/record.ts';
import { switchProblem, type ThanosSwitch } from '../../thanos/src/switch.ts';
import { factoryGateway, type Grants } from './factory-gateway.ts';

const GCP = { cloud: 'gcp', account: 'example-products', region: 'us-central1', environment: 'test', credentialRef: 'keymaster:acme-thanos/gcp', projectNumber: '123456789012' };
const AWS = { cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default', allowedFrom: ['203.0.113.7'] };
const ON = (product: string): ThanosSwitch => ({ product, thanos: 'on', deploy: true });
const folder = () => mkdtempSync(join(tmpdir(), 'shared-env-'));
const infra = (product: string, more: Partial<InfraRecord> = {}): InfraRecord => ({ product, environment: 'test', cloud: 'gcp', stack: 'database-website', resources: [], appliedAt: '2027-01-01T10:00:00.000Z', status: 'ready', ...more });
const grants: Grants = Object.fromEntries(buildDefinition({ commit: 'abcdef1' }).roles.map((r) => [`acme-${r.role}`, r.addons?.fleet?.actions ?? []]));

async function factory(fleetTest = true) {
  const gateway = await factoryGateway({ grants });
  const registry = new InMemoryProductRegistry();
  const people = { techLead: 'user:boss', pm: 'user:boss', owner: 'user:boss' };
  for (const id of ['notes', 'shop']) await registry.register({ name: id, repos: [`acme/${id}`], ...people, productId: id }, 5);
  if (fleetTest) await registry.register({ name: 'Fleet test product', repos: [], ...people, productId: FLEET, kind: 'new', fleetTest: true }, 5);
  const settings = new InMemoryAdminSettingsStore(), configs = new InMemoryConfigStore(), stateDir = folder();
  const server = createPortal({
    registry, configs, adminSettings: settings, apps: [], inspector: unconfiguredInspector, actor: () => 'tester', isAdmin: () => true, basePath: '/fleet',
    fleetStateDir: stateDir, agentAssertions: gateway.assertions(), thanosExec: async () => { throw new Error('no cloud command was expected'); },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  gateway.state.portal = `http://127.0.0.1:${(server.address() as AddressInfo).port}/fleet`;
  const env = gateway.run('acme-thanos');
  return {
    settings, configs, stateDir, env,
    ask: async (product: string) => (await callPortal<any>('GET', `/api/agent/products/${product}/environment`, undefined, { env: env as never, retryMs: [] })),
    close: () => { server.closeAllConnections(); server.close(); gateway.close(); },
  };
}

test('a product without a record of its own gets the fleet\'s cloud when Thanos asks, and one with its own keeps it', async () => {
  const f = await factory();
  try {
    await f.settings.put({ thanos: { deploys: 'yes' } }, 'user:boss');
    const before = await f.ask('notes');
    assert.equal(before.environment, null);
    assert.match(before.why, /A fleet admin connects a cloud once, in fleet setup/);
    await saveProductEnvironment(f.stateDir, FLEET, GCP);
    await saveProductEnvironment(f.stateDir, 'shop', AWS);
    // Ten at once write one and the same record.
    const all = await Promise.all(Array.from({ length: 10 }, () => f.ask('notes')));
    for (const a of all) assert.deepEqual(a, all[0]);
    const { updatedAt: _at, ...env } = all[0].environment;
    assert.deepEqual(env, { product: 'notes', stack: 'database-website', ...GCP });
    assert.deepEqual([all[0].thanos, all[0].deploy, all[0].repository, all[0].why], ['on', true, 'acme/notes', undefined]);
    assert.equal(await switchProblem(f.stateDir, 'notes'), undefined, 'the setting is written beside it');
    assert.equal((await f.ask('shop')).environment.cloud, 'aws');
    assert.ok(!existsSync(sharedMark(f.stateDir, 'shop')));
  } finally { f.close(); }
});

test('nothing is recorded while Thanos may not create, or while deploys are off for the product', async () => {
  const f = await factory();
  try {
    await saveProductEnvironment(f.stateDir, FLEET, GCP);
    for (const deploys of [undefined, 'no'] as const) {
      if (deploys) await f.settings.put({ thanos: { deploys } }, 'user:boss');
      const said = await f.ask('notes');
      assert.deepEqual([said.environment, /Thanos may not create and deploy/.test(said.why)], [null, true]);
    }
    await f.settings.put({ thanos: { deploys: 'yes' } }, 'user:boss');
    await f.configs.put('notes', { deploy: { enabled: false, environment: 'test' } }, 'user:boss');
    const off = await f.ask('notes');
    assert.deepEqual([off.environment, off.deploy, /Deploys are off for notes/.test(off.why)], [null, false, true]);
    assert.equal(await readEnvironment(f.stateDir, 'notes'), undefined);
  } finally { f.close(); }
});

test('a record with the id of the fleet\'s test product lends its cloud to nobody when there is no such product', async () => {
  const f = await factory(false);
  try {
    await f.settings.put({ thanos: { deploys: 'yes' } }, 'user:boss');
    await saveProductEnvironment(f.stateDir, FLEET, GCP);
    assert.equal((await f.ask('notes')).environment, null);
  } finally { f.close(); }
});

test('neither the hook nor the GitHub App key of the fleet\'s own job goes along: a product\'s own build could read them', async () => {
  const f = await factory();
  try {
    await f.settings.put({ thanos: { deploys: 'yes' } }, 'user:boss');
    await saveProductEnvironment(f.stateDir, FLEET, GCP);
    const wake = { url: 'https://factory.example', agent: 'acme-thanos', secret: 'bcl-hook' };
    await mkdir(dirname(jobFile(f.stateDir, FLEET)), { recursive: true });
    await writeFile(jobFile(f.stateDir, FLEET), JSON.stringify({ product: FLEET, environment: 'test', cloud: 'gcp', wake, githubApp: { appId: '1', keySecret: 'bcl-key' } }));
    assert.doesNotMatch(JSON.stringify(await f.ask('notes')), /bcl-hook|bcl-key/);
  } finally { f.close(); }
});

test('a first creation that was only started keeps the product where it is, in the record that Thanos sends the portal', async () => {
  const f = await factory();
  try {
    await f.settings.put({ thanos: { deploys: 'yes' } }, 'user:boss');
    await saveProductEnvironment(f.stateDir, FLEET, GCP);
    await f.ask('notes');
    const env = f.env as never, at = '/api/agent/products/notes/infrastructure/test';
    // As thanos_jobs.py writes it before it starts the job.
    await callPortal('PUT', at, { product: 'notes', environment: 'test', cloud: 'gcp', stack: 'database-website', resources: [], appliedAt: '', status: 'applying', reason: 'Its creation was started, and the job has not said yet what it made.', startedAt: '2027-01-01T10:00:00Z' }, { env, retryMs: [] });
    await saveProductEnvironment(f.stateDir, FLEET, { ...GCP, region: 'europe-west1' });
    assert.equal((await f.ask('notes')).environment.region, GCP.region);
    assert.deepEqual(await productCloud(f.stateDir, 'notes', FLEET, ON('notes')), { state: 'waits' });
    await callPortal('DELETE', at, undefined, { env, retryMs: [] });
    assert.equal((await f.ask('notes')).environment.region, 'europe-west1', 'nothing was begun, so it follows again');
  } finally { f.close(); }
});

test('the domain stays with the product it is for, the other choices go along, and what is missing is said', async () => {
  const dir = folder();
  await saveProductEnvironment(dir, FLEET, { ...AWS, protectData: true, domain: 'test.example.com', hostedZone: 'Z0123456789ABCDEFGHIJ' });
  const got = await ensureEnvironment(dir, 'notes', FLEET, ON('notes'));
  assert.ok('environment' in got);
  const { allowedFrom, protectData, domain, hostedZone } = got.environment;
  assert.deepEqual([allowedFrom, protectData, domain, hostedZone], [['203.0.113.7/32'], true, undefined, undefined]);
  const cloud = await productCloud(dir, 'notes', FLEET, ON('notes'));
  assert.equal(cloud!.state, 'missing');
  assert.match((cloud as { why: string }).why, /A fleet admin has to complete.*needs a domain name/);
});

test('the fleet\'s cloud changes: a product with nothing in the cloud follows, one with infrastructure stays', async () => {
  const dir = folder();
  await saveProductEnvironment(dir, FLEET, GCP);
  for (const p of ['notes', 'shop']) await ensureEnvironment(dir, p, FLEET, ON(p));
  // Begun and not finished: some of it may exist.
  await writeInfra(dir, infra('shop', { status: 'failed', appliedAt: '', reason: 'x' }));
  await saveProductEnvironment(dir, FLEET, { ...GCP, account: 'another-project', projectNumber: '999999999999' });
  for (const p of ['notes', 'shop']) await ensureEnvironment(dir, p, FLEET, ON(p));
  assert.deepEqual([(await readEnvironment(dir, 'notes'))!.account, (await readEnvironment(dir, 'shop'))!.account], ['another-project', 'example-products']);
});

test('a fleet admin\'s own record wins over the shared one, also when both are written at once', async () => {
  const dir = folder();
  await saveProductEnvironment(dir, FLEET, GCP);
  const own = { ...GCP, account: 'own-project-1', projectNumber: '999999999999' };
  await Promise.all([ensureEnvironment(dir, 'notes', FLEET, ON('notes')), saveProductEnvironment(dir, 'notes', own), ensureEnvironment(dir, 'notes', FLEET, ON('notes'))]);
  await ensureEnvironment(dir, 'notes', FLEET, ON('notes'));
  assert.equal((await readEnvironment(dir, 'notes'))!.account, 'own-project-1');
  assert.ok(!existsSync(sharedMark(dir, 'notes')));
});

test('looking writes nothing: the admin\'s page and the list of what is left only say what will be', async () => {
  const dir = folder();
  await saveProductEnvironment(dir, FLEET, GCP);
  const view = await productEnvironmentView(dir, 'notes', FLEET);
  assert.deepEqual([view.recorded, view.shared, view.environment!.account], [false, true, 'example-products']);
  assert.deepEqual(await productCloud(dir, 'notes', FLEET, ON('notes')), { state: 'waits' });
  assert.ok(!existsSync(environmentPath(dir, 'notes')));
});

test('what is left says how the product\'s place to deploy is', async () => {
  const dir = folder();
  const of = (more: Partial<ThanosSwitch> = {}, fleet: string | undefined = FLEET) => productCloud(dir, 'notes', fleet, { ...ON('notes'), ...more });
  assert.equal(await of({ deploy: false }), undefined);
  assert.match((await of() as { why: string }).why, /connects a cloud once/);
  const { projectNumber: _n, ...noNumber } = GCP;
  await saveProductEnvironment(dir, FLEET, noNumber);
  assert.match((await of() as { why: string }).why, /number of the Google Cloud project/);
  await saveProductEnvironment(dir, FLEET, GCP);
  assert.match((await of({ thanos: 'off' }) as { why: string }).why, /may not create and deploy/);
  await ensureEnvironment(dir, 'notes', FLEET, ON('notes'));
  await writeInfra(dir, infra('notes', { status: 'failed', appliedAt: '', reason: 'Permission denied' }));
  assert.deepEqual(await of(), { state: 'failed', why: 'Permission denied.' });
  await writeInfra(dir, infra('notes'));
  assert.deepEqual(await of(), { state: 'there' });
  await writeInfra(dir, infra('notes', { status: 'destroying' }));
  assert.deepEqual(await of(), { state: 'removed' });
  // Deployed before the portal kept a record of the infrastructure: nobody removed it.
  await clearRecords(dir, 'notes', 'test');
  await mkdir(dirname(jobFile(dir, 'notes')), { recursive: true });
  await writeFile(jobFile(dir, 'notes'), JSON.stringify({ product: 'notes', environment: 'test', cloud: 'gcp' }));
  assert.deepEqual(await of(), { state: 'removed' });
  await writeJson(deploymentPath(dir, 'notes', 'test'), { product: 'notes', environment: 'test', cloud: 'gcp', url: null, sha: 'a'.repeat(40), deployedBy: 'thanos', status: 'deployed', deployedAt: '2027-01-01T10:00:00.000Z' });
  assert.deepEqual(await of(), { state: 'there' });
  await writeFile(environmentPath(dir, FLEET), 'not json');
  assert.match((await productCloud(dir, 'shop', FLEET, ON('shop')) as { why: string }).why, /could not be read/);
});

test('long ids that begin alike give two products different names in the one account', () => {
  const env = (product: string) => namesOf({ ...GCP, product, stack: 'database-website', updatedAt: '' } as never);
  const [a, b] = ['one', 'two'].map((end) => env(`customer-onboarding-and-billing-portal-${end}`.slice(0, 41)));
  for (const k of ['prefix', 'runtimeAccount', 'connector'] as const) assert.notEqual(a![k], b![k]);
});
