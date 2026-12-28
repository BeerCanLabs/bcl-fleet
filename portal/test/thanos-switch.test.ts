// "Let Thanos create and deploy": the fleet admin's answer reaches the file Thanos reads (docs/thanos-environments.md section 3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileAdminSettingsStore, InMemoryAdminSettingsStore, type AdminSettingsStore } from '../src/admin/store.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { ThanosSwitches } from '../src/setup/thanos-switch.ts';
import type { Exec } from '../../thanos/src/exec.ts';
import { validateEnvironment, writeEnvironment } from '../../thanos/src/record.ts';
import { switchPath, switchProblem } from '../../thanos/src/switch.ts';

const env = (product: string) => validateEnvironment({ product, cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default', allowedFrom: ['203.0.113.7'] }).record!;
const read = async (dir: string, product = 'notes') => JSON.parse(await readFile(switchPath(dir, product), 'utf8')) as unknown;
const exists = (dir: string, product: string) => readFile(switchPath(dir, product), 'utf8').then(() => true, () => false);
const ENV = { cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default', allowedFrom: ['203.0.113.7'] };

async function withPortal(opts: { settings?: AdminSettingsStore; stateDir?: string; exec?: Exec; products?: string[] } = {}) {
  const stateDir = opts.stateDir ?? await mkdtemp(join(tmpdir(), 'thanos-switch-'));
  const registry = new InMemoryProductRegistry();
  for (const id of opts.products ?? ['notes']) await registry.register({ name: id, repos: ['acme/' + id], techLead: 'user:po', pm: 'user:po', owner: 'user:po', productId: id }, 5);
  const settings = opts.settings ?? new InMemoryAdminSettingsStore();
  const server = createPortal({
    registry, configs: new InMemoryConfigStore(), adminSettings: settings, apps: [], inspector: unconfiguredInspector, actor: () => 'tester',
    isAdmin: (req) => /boss/.test(req.headers['x-as'] as string ?? ''), fleetStateDir: stateDir,
    thanosCredentialCheck: async () => ({ status: 'reachable' as const, detail: 'ok' }),
    thanosExec: opts.exec ?? (async () => { throw new Error('no cloud command was expected'); }),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const cookies = new Map<string, string>();
  const call = async (who: string, method: string, path: string, body?: unknown) => {
    if (!cookies.has(who)) {
      const r = await fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ principal: 'user:' + who }), redirect: 'manual' });
      cookies.set(who, r.headers.get('set-cookie')!.split(';')[0]!);
    }
    const r = await fetch(base + path, { method, headers: { cookie: cookies.get(who)!, 'x-as': who, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: await r.json() as Record<string, any> };
  };
  return { server, stateDir, settings, registry, call };
}

test('the answer is recorded with who gave it and when, an unchanged answer keeps its record, and only yes or no is accepted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'thanos-switch-settings-'));
  for (const store of [new InMemoryAdminSettingsStore(), new FileAdminSettingsStore(dir)]) {
    assert.deepEqual((await store.get()).thanos, { deploys: '', answered_by: '', answered_at: '' });
    const first = (await store.put({ thanos: { deploys: 'yes', answered_by: 'user:someone', answered_at: '2001-01-01' } }, 'user:boss')).thanos;
    assert.equal(first.answered_by, 'user:boss');
    assert.ok(Date.parse(first.answered_at) > Date.parse('2026-01-01'));
    assert.deepEqual((await store.put({ company_name: 'Acme' }, 'user:other')).thanos, first, 'left out: kept');
    assert.deepEqual((await store.put({ thanos: { deploys: 'yes' } }, 'user:other')).thanos, first);
    assert.equal((await store.put({ thanos: { deploys: 'no' } }, 'user:other')).thanos.answered_by, 'user:other');
    for (const bad of [{ deploys: 'maybe' }, { deploys: true }, { deploys: 'yes', extra: 1 }, 'yes']) await assert.rejects(store.put({ thanos: bad }, 'user:boss'));
    assert.equal((await store.get()).thanos.deploys, 'no');
  }
});

test('each save reaches Thanos: the answer, a product\'s own deploy setting, and a new environment', async () => {
  const w = await withPortal();
  try {
    assert.equal((await w.call('boss', 'PUT', '/portal-api/thanos-environments/notes', ENV)).status, 200);
    assert.deepEqual(await read(w.stateDir), { product: 'notes', thanos: 'unanswered', deploy: true });
    assert.match((await switchProblem(w.stateDir, 'notes'))!, /no fleet admin has said yet/);

    assert.equal((await w.call('boss', 'PUT', '/portal-api/fleet-settings', { thanos: { deploys: 'yes' } })).status, 200);
    assert.equal(await switchProblem(w.stateDir, 'notes'), undefined);

    assert.equal((await w.call('po', 'PUT', '/api/products/notes/config', { deploy: { enabled: false, environment: 'test' } })).status, 200);
    assert.deepEqual(await read(w.stateDir), { product: 'notes', thanos: 'on', deploy: false });
    assert.match((await switchProblem(w.stateDir, 'notes'))!, /deploy\.enabled/);
    assert.equal((await w.call('po', 'PUT', '/api/products/notes/config', {})).status, 200);
    assert.equal(await switchProblem(w.stateDir, 'notes'), undefined);

    // The other settings route writes it too.
    assert.equal((await w.call('boss', 'PUT', '/api/admin/settings', { thanos: { deploys: 'no' } })).status, 200);
    assert.deepEqual(await read(w.stateDir), { product: 'notes', thanos: 'off', deploy: true });
  } finally { w.server.close(); }
});

test('only a fleet admin turns it on, and a product owner cannot', async () => {
  const w = await withPortal();
  try {
    for (const path of ['/portal-api/fleet-settings', '/api/admin/settings']) assert.equal((await w.call('po', 'PUT', path, { thanos: { deploys: 'yes' } })).status, 403);
    assert.equal((await w.call('po', 'PUT', '/portal-api/thanos-environments/notes', ENV)).status, 403);
    assert.equal((await w.settings.get()).thanos.deploys, '');
    assert.equal(await exists(w.stateDir, 'notes'), false);
  } finally { w.server.close(); }
});

test('an install with an environment from before the question: written as not answered at start, and said in fleet setup', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'thanos-switch-'));
  await writeEnvironment(stateDir, env('notes'));
  const w = await withPortal({ stateDir });
  try {
    for (let i = 0; i < 100 && !await exists(stateDir, 'notes'); i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(await read(stateDir), { product: 'notes', thanos: 'unanswered', deploy: true });
    const r = await w.call('boss', 'GET', '/portal-api/fleet-settings');
    assert.match(r.body.readiness.find((x: { id: string }) => x.id === 'fleet-config').detail, /Let Thanos create and deploy \(until it is answered, Thanos creates and deploys nothing\)/);
  } finally { w.server.close(); }
});

test('settings that cannot be read count as off, for the fleet and for one product', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'thanos-switch-'));
  for (const p of ['notes', 'shop']) await writeEnvironment(stateDir, env(p));
  const broken = async () => { throw new Error('not JSON'); };
  const on = new InMemoryAdminSettingsStore();
  await on.put({ thanos: { deploys: 'yes' } }, 'user:boss');
  const configs = new InMemoryConfigStore();
  await new ThanosSwitches(stateDir, on, configs).write();
  assert.equal(await switchProblem(stateDir, 'shop'), undefined);
  await new ThanosSwitches(stateDir, on, { latest: async (p) => (p === 'shop' ? broken() : null) }).write();
  assert.equal(await switchProblem(stateDir, 'notes'), undefined);
  assert.match((await switchProblem(stateDir, 'shop'))!, /could not read/);
  await new ThanosSwitches(stateDir, { get: broken }, configs).write();
  assert.match((await switchProblem(stateDir, 'notes'))!, /could not read/);
});

test('two saves at once: Thanos ends with the last one', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'thanos-switch-'));
  await writeEnvironment(stateDir, env('notes'));
  const settings = new InMemoryAdminSettingsStore();
  const switches = new ThanosSwitches(stateDir, settings, new InMemoryConfigStore());
  await settings.put({ thanos: { deploys: 'yes' } }, 'user:boss');
  const a = switches.write();
  await settings.put({ thanos: { deploys: 'no' } }, 'user:boss');
  await Promise.all([a, switches.write()]);
  assert.deepEqual(await read(stateDir), { product: 'notes', thanos: 'off', deploy: true });
});

test('a change that cannot be written where Thanos reads it is an error the admin sees, and the other products still get it', async () => {
  const w = await withPortal({ products: ['notes', 'shop'] });
  try {
    for (const p of ['notes', 'shop']) assert.equal((await w.call('boss', 'PUT', '/portal-api/thanos-environments/' + p, ENV)).status, 200);
    await rm(join(w.stateDir, 'environments', 'notes'), { recursive: true });
    await writeFile(join(w.stateDir, 'environments', 'notes'), 'a file where the folder was');
    const r = await w.call('boss', 'PUT', '/portal-api/fleet-settings', { thanos: { deploys: 'yes' } });
    assert.deepEqual([r.status, r.body.error], [500, 'thanos_switch_not_written']);
    assert.match(r.body.errors[0], /^Your change is saved, but it could not be written where Thanos reads it for: notes\./);
    assert.ok(!r.body.errors[0].includes(w.stateDir), 'no file path is shown');
    assert.deepEqual(await read(w.stateDir, 'shop'), { product: 'shop', thanos: 'on', deploy: true });
  } finally { w.server.close(); }
});

test('a CI/CD job gets its own copy; when the portal cannot copy it, the admin is told which job still has the old answer', async () => {
  let code = 0;
  const calls: string[] = [];
  const exec: Exec = async (_cmd, args) => { calls.push(args.join(' ')); return { code, stdout: '', stderr: code ? 'access denied' : '', missing: false }; };
  const w = await withPortal({ exec, products: ['notes', 'shop'] });
  try {
    for (const p of ['notes', 'shop']) assert.equal((await w.call('boss', 'PUT', '/portal-api/thanos-environments/' + p, ENV)).status, 200);
    await mkdir(join(w.stateDir, 'cicd', 'notes'), { recursive: true });
    await writeFile(join(w.stateDir, 'cicd', 'notes', 'job.json'), JSON.stringify({ product: 'notes', environment: 'test', cloud: 'aws', job: 'bcl-notes-test' }));
    const ok = await w.call('boss', 'PUT', '/portal-api/fleet-settings', { thanos: { deploys: 'no' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.notices, undefined);
    assert.equal(calls.length, 1, 'only the product with a job');
    assert.match(calls[0]!, /environments\/notes\/switch\.json s3:\/\/bcl-notes-test-fleet-state\/environments\/notes\/switch\.json/);
    code = 1;
    const failed = await w.call('boss', 'PUT', '/portal-api/fleet-settings', { thanos: { deploys: 'no' } });
    assert.equal(failed.status, 200);
    assert.match(failed.body.notices.join(), /^The CI\/CD job of notes does not have this change yet .*switch push --product notes/);
  } finally { w.server.close(); }
});
