// Guided setup records Thanos's per-product environment; readiness shows Thanos and Tessa from the real checks (#108, #111).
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
import type { EnvironmentRecord } from '../../thanos/src/record.ts';

async function withPortal(opts: { admin?: boolean; check?: (env: EnvironmentRecord) => Promise<CredentialCheck>; realCheck?: boolean } = {}) {
  const registry = new InMemoryProductRegistry();
  const stateDir = await mkdtemp(join(tmpdir(), 'fleet-state-'));
  const server = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    adminSettings: new InMemoryAdminSettingsStore(),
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
    await registry.register({ name: 'Notes', repos: ['acme/notes'], techLead: 'user:admin', pm: 'user:admin', owner: 'user:admin', productId: 'notes' }, 5);
    let r = await readiness(base, cookie);
    assert.equal(r.thanos!.state, 'not-configured');
    assert.match(r.thanos!.detail, /no environment is recorded for product notes/);

    assert.deepEqual(await (await fetch(base + '/portal-api/thanos-environments/notes', { headers: { cookie } })).json(), { product: 'notes', recorded: false, infrastructureExists: false });
    const saved = await put(base, cookie, 'notes', notes);
    assert.equal(saved.status, 200);
    const rec = JSON.parse(await readFile(join(stateDir, 'environments', 'notes.json'), 'utf8'));
    assert.equal(rec.credentialRef, 'keymaster:thanos/gcp');
    assert.equal(rec.account, 'notes-project-1');
    assert.equal(rec.stack, 'database-website');

    // A keymaster reference is resolved where the factory harness delivers it. The portal does not run inside a
    // factory run here, so it was not delivered: Not reachable with the reason, never Not checked and never Ready.
    r = await readiness(base, cookie);
    assert.equal(r.thanos!.state, 'not-reachable');
    assert.match(r.thanos!.detail, /notes: Not reachable: gcp notes-project-1/);
    assert.match(r.thanos!.detail, /did not deliver/);
    assert.doesNotMatch(r.thanos!.detail, /Not checked/);

  } finally { server.close(); }
});

test('a product whose credential the cloud accepts is Ready', async () => {
  const { server, base, registry } = await withPortal();
  try {
    const cookie = await signIn(base, 'user:admin');
    await registry.register({ name: 'Notes', repos: ['acme/notes'], techLead: 'user:admin', pm: 'user:admin', owner: 'user:admin', productId: 'notes' }, 5);
    assert.equal((await put(base, cookie, 'notes', { ...notes, credentialRef: 'gcp-default' })).status, 200);
    let r = await readiness(base, cookie);
    assert.equal(r.thanos!.state, 'ready');

    await registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: 'user:admin', pm: 'user:admin', owner: 'user:admin', productId: 'shop' }, 5);
    r = await readiness(base, cookie);
    assert.equal(r.thanos!.state, 'not-configured', 'one product without an environment keeps the item Not configured');
    assert.match(r.thanos!.detail, /shop: Not configured: no environment is recorded/);
  } finally { server.close(); }
});

test('a refused credential is Not reachable, and a check that cannot run is Not checked', async () => {
  let result: CredentialCheck = { status: 'not-reachable', detail: 'AWS refused the default AWS credential chain' };
  const { server, base, registry } = await withPortal({ check: async () => result });
  try {
    const cookie = await signIn(base, 'user:admin');
    await registry.register({ name: 'Notes', repos: ['acme/notes'], techLead: 'user:admin', pm: 'user:admin', owner: 'user:admin', productId: 'notes' }, 5);
    assert.equal((await put(base, cookie, 'notes', { cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default' })).status, 200);
    let r = await readiness(base, cookie);
    assert.equal(r.thanos!.state, 'not-reachable');
    result = { status: 'not-checked', detail: 'the AWS CLI is not installed where Thanos runs' };
    r = await readiness(base, cookie);
    assert.equal(r.thanos!.state, 'not-checked');
  } finally { server.close(); }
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

test('review #118: each product keeps its own state in the Thanos readiness detail, and a wrong-cloud reference is refused with the accepted forms, not the value', async () => {
  const { server, base, registry } = await withPortal({ check: async (env: EnvironmentRecord) => (env.product === 'notes'
    ? { status: 'not-checked' as const, detail: 'the AWS CLI is not installed where Thanos runs' }
    : { status: 'not-reachable' as const, detail: 'GCP refused the credential' }) });
  try {
    const cookie = await signIn(base, 'user:admin');
    for (const id of ['notes', 'shop']) await registry.register({ name: id, repos: ['acme/' + id], techLead: 'user:admin', pm: 'user:admin', owner: 'user:admin', productId: id }, 5);
    assert.equal((await put(base, cookie, 'notes', { cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default' })).status, 200);
    assert.equal((await put(base, cookie, 'shop', { cloud: 'gcp', account: 'notes-project-1', region: 'us-central1', environment: 'test', credentialRef: 'gcp-default' })).status, 200);
    const r = await readiness(base, cookie);
    assert.equal(r.thanos!.state, 'not-reachable');
    assert.match(r.thanos!.detail, /notes: Not checked: /);
    assert.match(r.thanos!.detail, /shop: Not reachable: /);
    const bad = await put(base, cookie, 'notes', { cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'gcp-account:someone' });
    assert.equal(bad.status, 400);
    const text = JSON.stringify(await bad.json());
    assert.match(text, /Accepted forms: keymaster:thanos\/<name>, aws-profile:<profile>/);
    assert.doesNotMatch(text, /someone/);
  } finally { server.close(); }
});
