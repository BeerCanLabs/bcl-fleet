// Guided setup records Thanos's per-product environment; readiness shows Thanos and Tessa from the real checks (#108, #111).
import { writeSwitch } from '../../thanos/src/switch.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import type { CredentialCheck } from '../../thanos/src/provision.ts';
import { validateEnvironment, writeEnvironment, writeInfra, type EnvironmentRecord, type InfraRecord } from '../../thanos/src/record.ts';
import { productEnvironmentView, FLEET_TEST_PRODUCT_ID, saveProductEnvironment, thanosAndTessaReadiness } from '../src/setup/thanos-env.ts';

// Thanos and Tessa readiness are checked against the fleet's test product (docs/guided-setup.md, "The fleet's test product").
const T = FLEET_TEST_PRODUCT_ID;
const registerTestProduct = (registry: InMemoryProductRegistry) => registry.register({
  name: 'Fleet test product', repos: [], techLead: 'user:admin', pm: 'user:admin', owner: 'user:admin', productId: T, kind: 'new', fleetTest: true,
}, 5);

async function withPortal(opts: { admin?: boolean; check?: (env: EnvironmentRecord) => Promise<CredentialCheck>; realCheck?: boolean } = {}) {
  const registry = new InMemoryProductRegistry();
  const stateDir = await mkdtemp(join(tmpdir(), 'fleet-state-'));
  const adminSettings = new InMemoryAdminSettingsStore();
  await adminSettings.put({ thanos: { deploys: 'yes' } }, 'user:admin');
  const server = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    adminSettings,
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    isAdmin: () => opts.admin ?? true,
    fleetStateDir: stateDir,
    ...(opts.realCheck ? {} : { thanosCredentialCheck: opts.check ?? (async () => ({ status: 'reachable' as const, detail: 'test cloud accepts the credential' })) }),
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return { server, base, registry, stateDir };
}

async function signIn(base: string, principal: string) {
  const res = await fetch(base + '/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/setup' }), redirect: 'manual',
  });
  assert.equal(res.status, 303);
  return res.headers.get('set-cookie')!.split(';')[0]!;
}

const notes = { cloud: 'gcp', account: 'notes-project-1', region: 'us-central1', environment: 'test', credentialRef: 'keymaster:thanos/gcp' };

async function readiness(base: string, cookie: string) {
  const ctx = await (await fetch(base + '/portal-api/guided-setup', { headers: { cookie } })).json() as { readiness: { id: string; state: string; detail: string }[] };
  return Object.fromEntries(ctx.readiness.map((r) => [r.id, r]));
}

async function put(base: string, cookie: string, product: string, body: unknown) {
  return fetch(base + '/portal-api/thanos-environments/' + product, { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

test('guided setup records a product environment in the record Thanos reads, references only', async () => {
  const { server, base, registry, stateDir } = await withPortal({ realCheck: true });
  try {
    const cookie = await signIn(base, 'user:admin');
    await registerTestProduct(registry);
    let r = await readiness(base, cookie);
    assert.equal(r.thanos!.state, 'not-configured');
    assert.equal(r.thanos!.detail, "Not configured: the fleet's test product fleet-test-product has no environment recorded yet: answer its cloud account and credential reference. The saved guidelines have no complete cloud, region and environment, so answer those too.");

    assert.deepEqual(await (await fetch(base + '/portal-api/thanos-environments/' + T, { headers: { cookie } })).json(), { product: T, recorded: false, infrastructureExists: false });
    const saved = await put(base, cookie, T, notes);
    assert.equal(saved.status, 200);
    const rec = JSON.parse(await readFile(join(stateDir, 'environments', T + '.json'), 'utf8'));
    assert.equal(rec.credentialRef, 'keymaster:thanos/gcp');
    assert.equal(rec.account, 'notes-project-1');
    assert.equal(rec.stack, 'database-website');

    // A keymaster reference is resolved where the factory harness delivers it. The portal does not run inside a
    // factory run here, so it tried nothing and says so: never Not reachable, as if the cloud had refused, and never Ready.
    r = await readiness(base, cookie);
    assert.equal(r.thanos!.state, 'not-checked');
    assert.match(r.thanos!.detail, /^Not checked: the fleet's test product fleet-test-product: Not checked: gcp notes-project-1/);
    assert.match(r.thanos!.detail, /the portal can't try it, and no run has reported/);
    assert.doesNotMatch(r.thanos!.detail, /Not reachable|Ready/);

  } finally { server.close(); }
});

test('the fleet\'s test product whose credential the cloud accepts is Ready, and product teams\' products do not change it', async () => {
  const { server, base, registry } = await withPortal();
  try {
    const cookie = await signIn(base, 'user:admin');
    await registerTestProduct(registry);
    assert.equal((await put(base, cookie, T, { ...notes, credentialRef: 'gcp-default' })).status, 200);
    let r = await readiness(base, cookie);
    assert.equal(r.thanos!.state, 'ready');
    assert.match(r.thanos!.detail, /^Ready: the fleet's test product fleet-test-product: Ready: gcp notes-project-1/);

    await registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: 'user:admin', pm: 'user:admin', owner: 'user:admin', productId: 'shop' }, 5);
    r = await readiness(base, cookie);
    assert.equal(r.thanos!.state, 'ready', 'a product team\'s product without an environment does not change the fleet item');
    assert.doesNotMatch(r.thanos!.detail, /shop/);
  } finally { server.close(); }
});

test('per-product readiness still lists every product it is given, and one product without an environment keeps it Not configured', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'fleet-state-'));
  assert.equal((await saveProductEnvironment(stateDir, 'notes', { ...notes, credentialRef: 'gcp-default' })).status, 200);
  await writeSwitch(stateDir, { product: 'notes', thanos: 'on', deploy: true });
  const ok = async () => ({ status: 'reachable' as const, detail: 'test cloud accepts the credential' });
  assert.equal((await thanosAndTessaReadiness(stateDir, ['notes'], ok)).thanos.state, 'ready');
  const r = await thanosAndTessaReadiness(stateDir, ['notes', 'shop'], ok);
  assert.equal(r.thanos.state, 'not-configured');
  assert.match(r.thanos.detail, /notes: Ready: /);
  assert.match(r.thanos.detail, /shop: Not configured: no environment is recorded/);
});

test('the number of a Google Cloud project is asked for once in a project, and belongs to no other', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'fleet-state-'));
  const save = async (product: string, more: object) => (await saveProductEnvironment(stateDir, product, { ...notes, credentialRef: 'gcp-default', ...more }));
  const number = async (product: string) => (await productEnvironmentView(stateDir, product)).environment!.projectNumber;
  assert.equal((await save('notes', {})).status, 200);
  assert.equal(await number('notes'), undefined);
  assert.equal((await save('notes', { projectNumber: 'notes-project-1' })).status, 400);
  assert.equal((await save('notes', { projectNumber: '123456789012' })).status, 200);
  assert.equal((await save('shop', {})).status, 200);
  assert.equal(await number('shop'), '123456789012', 'the same project');
  assert.equal((await save('api', { account: 'another-project-2' })).status, 200);
  assert.equal(await number('api'), undefined);
  assert.equal((await save('notes', { account: 'another-project-2' })).status, 200);
  assert.equal(await number('notes'), undefined, 'the number of the project it left is not kept');
  assert.equal((await save('web', { cloud: 'aws', account: '123456789012', region: 'us-east-1', credentialRef: 'aws-default', projectNumber: '123456789012' })).status, 400);
});

test('a refused credential is Not reachable, and a check that cannot run is Not checked', async () => {
  let result: CredentialCheck = { status: 'not-reachable', detail: 'AWS refused the default AWS credential chain' };
  const { server, base, registry } = await withPortal({ check: async () => result });
  try {
    const cookie = await signIn(base, 'user:admin');
    await registerTestProduct(registry);
    assert.equal((await put(base, cookie, T, { cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default' })).status, 200);
    let r = await readiness(base, cookie);
    assert.equal(r.thanos!.state, 'not-reachable');
    result = { status: 'not-checked', detail: 'the AWS CLI is not installed where Thanos runs' };
    r = await readiness(base, cookie);
    assert.equal(r.thanos!.state, 'not-checked');
  } finally { server.close(); }
});

test('a portal that can try no credential goes by what Thanos reported, whatever the credential', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'fleet-state-'));
  const check = async () => ({ status: 'not-checked' as const, detail: 'the gcloud CLI is not installed where Thanos runs' });
  await writeEnvironment(stateDir, validateEnvironment({ product: T, ...notes, credentialRef: 'gcp-default' }).record!);
  await writeSwitch(stateDir, { product: T, thanos: 'on', deploy: true });
  const infra: InfraRecord = { product: T, environment: 'test', cloud: 'gcp', stack: 'database-website', resources: [{ kind: 'sql', name: 'db' }], appliedAt: '2026-12-31T01:25:43.957Z' };
  let r = await thanosAndTessaReadiness(stateDir, [T], check);
  assert.match(r.thanos.detail, /The portal has no gcloud CLI to ask the cloud with, so it can't try this credential, and no run has reported/);
  assert.doesNotMatch(r.thanos.detail, /gets this credential/);
  await writeInfra(stateDir, infra);
  r = await thanosAndTessaReadiness(stateDir, [T], check);
  assert.equal(r.thanos.state, 'ready', r.thanos.detail);
  assert.match(r.thanos.detail, /Thanos reported that he created the infrastructure on 2026-12-31/);
  await writeInfra(stateDir, { ...infra, appliedAt: '', status: 'failed', reason: 'no quota' });
  r = await thanosAndTessaReadiness(stateDir, [T], check);
  assert.deepEqual([r.thanos.state, /no quota/.test(r.thanos.detail)], ['not-reachable', true], r.thanos.detail);
});

test('secret-shaped answers and references for the other cloud are refused without repeating the value', async () => {
  const { server, base, registry, stateDir } = await withPortal();
  try {
    const cookie = await signIn(base, 'user:admin');
    await registry.register({ name: 'Notes', repos: ['acme/notes'], techLead: 'user:admin', pm: 'user:admin', owner: 'user:admin', productId: 'notes' }, 5);
    const secret = 'AKIA' + 'Q'.repeat(16);
    const res = await put(base, cookie, 'notes', { ...notes, cloud: 'aws', account: '123456789012', region: 'us-east-1', credentialRef: 'aws-profile:' + secret });
    assert.equal(res.status, 400);
    const text = await res.text();
    assert.match(text, /secret_rejected/);
    assert.ok(!text.includes(secret), 'the refused value is not repeated');
    await assert.rejects(readFile(join(stateDir, 'environments', 'notes.json'), 'utf8'));

    const wrongCloud = await put(base, cookie, 'notes', { ...notes, credentialRef: 'aws-profile:thanos' });
    assert.equal(wrongCloud.status, 400);
    const local = await put(base, cookie, 'notes', { ...notes, cloud: 'local' });
    assert.equal(local.status, 400);
    const badAccount = await put(base, cookie, 'notes', { ...notes, cloud: 'aws', region: 'us-east-1', account: '123', credentialRef: 'aws-default' });
    assert.equal(badAccount.status, 400);
    assert.equal((await put(base, cookie, 'missing', notes)).status, 404);
  } finally { server.close(); }
});

test('only a signed-in fleet admin can read or record a product environment', async () => {
  const { server, base, registry } = await withPortal({ admin: false });
  try {
    await registry.register({ name: 'Notes', repos: ['acme/notes'], techLead: 'user:m', pm: 'user:m', owner: 'user:m', productId: 'notes' }, 5);
    assert.equal((await fetch(base + '/portal-api/thanos-environments/notes')).status, 401);
    const cookie = await signIn(base, 'user:m');
    assert.equal((await fetch(base + '/portal-api/thanos-environments/notes', { headers: { cookie } })).status, 403);
    assert.equal((await put(base, cookie, 'notes', notes)).status, 403);
  } finally { server.close(); }
});

test('Tessa readiness comes from her recorded setup state', async () => {
  const { server, base, stateDir } = await withPortal();
  try {
    const cookie = await signIn(base, 'user:admin');
    let r = await readiness(base, cookie);
    assert.equal(r.tessa!.state, 'not-set-up');
    await mkdir(join(stateDir, 'tessa'), { recursive: true });
    await writeFile(join(stateDir, 'tessa', 'setup.json'), JSON.stringify({ browser: 'chromium', installed: false, launches: false, reason: 'the Playwright browser does not launch', checkedAt: '2026-12-20T18:00:00.000Z' }));
    r = await readiness(base, cookie);
    assert.equal(r.tessa!.state, 'not-set-up');
    assert.match(r.tessa!.detail, /does not launch/);
    await writeFile(join(stateDir, 'tessa', 'setup.json'), JSON.stringify({ browser: 'chromium', installed: true, launches: true, version: '131', checkedAt: '2026-12-20T18:00:00.000Z' }));
    r = await readiness(base, cookie);
    assert.equal(r.tessa!.state, 'ready');
    await writeFile(join(stateDir, 'tessa', 'setup.json'), '{not json');
    r = await readiness(base, cookie);
    assert.equal(r.tessa!.state, 'not-checked');
  } finally { server.close(); }
});

test('the environment questions in the chat use buttons and labelled name fields only', async () => {
  const { server, base } = await withPortal();
  try {
    const js = await (await fetch(base + '/ui/flow-client.js')).text();
    assert.match(js, /Where should Thanos create the cloud infrastructure for/);
    assert.match(js, /Set up later/);
    assert.match(js, /Keymaster secret for Thanos/);
    assert.doesNotMatch(js, /Type your answer/);
  } finally { server.close(); }
});

test('review #118: each product keeps its own state in the per-product Thanos readiness detail, and a wrong-cloud reference is refused with the accepted forms, not the value', async () => {
  const check = async (env: EnvironmentRecord) => (env.product === 'notes'
    ? { status: 'not-checked' as const, detail: 'the AWS CLI is not installed where Thanos runs' }
    : { status: 'not-reachable' as const, detail: 'GCP refused the credential' });
  const { server, base, registry, stateDir } = await withPortal({ check });
  try {
    const cookie = await signIn(base, 'user:admin');
    for (const id of ['notes', 'shop']) await registry.register({ name: id, repos: ['acme/' + id], techLead: 'user:admin', pm: 'user:admin', owner: 'user:admin', productId: id }, 5);
    assert.equal((await put(base, cookie, 'notes', { cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default' })).status, 200);
    assert.equal((await put(base, cookie, 'shop', { cloud: 'gcp', account: 'notes-project-1', region: 'us-central1', environment: 'test', credentialRef: 'gcp-default' })).status, 200);
    const r = await thanosAndTessaReadiness(stateDir, ['notes', 'shop'], check);
    assert.equal(r.thanos.state, 'not-reachable');
    assert.match(r.thanos.detail, /notes: Not checked: /);
    assert.match(r.thanos.detail, /shop: Not reachable: /);
    const bad = await put(base, cookie, 'notes', { cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'gcp-account:someone' });
    assert.equal(bad.status, 400);
    const text = JSON.stringify(await bad.json());
    assert.match(text, /Accepted forms: keymaster:thanos\/<name>, aws-profile:<profile>/);
    assert.doesNotMatch(text, /someone/);
  } finally { server.close(); }
});

test('what an environment still misses is said by the fields of the portal\'s call, one thing after the other', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-state-'));
  const aws = { cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'keymaster:thanos/aws-role' };
  const save = async (more: object) => { const r = await saveProductEnvironment(dir, 'notes', { ...aws, ...more }); assert.equal(r.status, 200); return productEnvironmentView(dir, 'notes'); };
  let v = await save({ protectData: true });
  assert.deepEqual([Object.keys(v.missing!), /allowedFrom/.test(v.needs!)], [['allowedFrom'], true]);
  v = await save({ allowedFrom: ['203.0.113.7'] });
  assert.deepEqual([Object.keys(v.missing!), /domain, with hostedZone/.test(v.needs!)], [['domain', 'hostedZone'], true], v.needs);
  assert.doesNotMatch(v.needs!, /cli\.ts|--/);
  v = await save({ domain: 'notes.example.com', hostedZone: 'Z0123456789ABCDEFGHIJ' });
  assert.deepEqual([v.needs, v.missing], [undefined, undefined]);
});
