import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { FileProductRegistry, RegistryFileError } from '../src/registry/product.ts';

const ok = { name: 'Pantry List', repos: ['example-org/pantry-list'], techLead: 'user:pat.po', pm: 'user:pat.po' };
const dir = () => mkdtempSync(join(tmpdir(), 'registry-file-'));

test('registered products are written to products.json and loaded again by a new registry', async () => {
  const d = dir();
  const a = new FileProductRegistry(d);
  await a.register(ok);
  await a.setTeam('pantry-list', [{ id: 'user:pat.po', role: 'product_owner' }, { id: 'user:tl.lee', role: 'tech_lead' }]);
  await a.recordFlowRun('pantry-list', { runId: 'run-1', state: 'succeeded', progress: 'done', startedBy: 'user:pat.po' });
  const b = new FileProductRegistry(d);
  const p = await b.get('pantry-list');
  assert.equal(p?.name, 'Pantry List');
  assert.equal(p?.team.length, 2);
  assert.equal(p?.flowRun?.runId, 'run-1');
  assert.deepEqual(await b.productForRepo('Example-Org/Pantry-List'), { productId: 'pantry-list' });
  assert.deepEqual(await b.listIds(), ['pantry-list']);
  assert.deepEqual(readdirSync(d), ['products.json']);
});

test('a brand-new product keeps its claimed repo across a restart', async () => {
  const d = dir();
  const a = new FileProductRegistry(d);
  await a.register({ ...ok, name: 'New Site', repos: [], kind: 'new' });
  await a.claimRepo('new-site', 'example-org/new-site');
  await a.recordNewProductSetup('new-site', { board: 'example-org/projects/1', boardUrl: 'https://github.com/orgs/example-org/projects/1', sdlcCommit: 'abc123', appVisibility: { cody: true, rev: true } });
  const b = new FileProductRegistry(d);
  const p = await b.get('new-site');
  assert.deepEqual(p?.repos, ['example-org/new-site']);
  assert.equal(p?.board, 'example-org/projects/1');
  assert.deepEqual(await b.productForRepo('example-org/new-site'), { productId: 'new-site' });
});

test('a repo is registered for an admin only when the product asked for it and no other product has it, and it is kept', async () => {
  const d = dir();
  const a = new FileProductRegistry(d);
  await a.register(ok);
  await a.register({ ...ok, name: 'Other', repos: ['example-org/other'] });
  await assert.rejects(a.claimAdminRepo('pantry-list', 'example-org/api'), /did not ask/);
  await a.recordRepo('pantry-list', { reposToProve: ['example-org/api', 'example-org/other'] });
  await a.claimAdminRepo('pantry-list', 'example-org/api');
  await assert.rejects(a.claimAdminRepo('pantry-list', 'example-org/other'), /already claimed/);
  const p = await new FileProductRegistry(d).get('pantry-list');
  assert.deepEqual([p?.repos, p?.reposToProve], [['example-org/pantry-list', 'example-org/api'], ['example-org/other']]);
});

test('no file yet means no registered products', async () => {
  const r = new FileProductRegistry(dir());
  assert.deepEqual(await r.list(), []);
});

test('an unreadable products file fails plainly and is left unchanged', async () => {
  for (const [content, why] of [['{not json', /not valid JSON/], ['{"items": []}', /does not hold a list of products/], ['{"products": [{"name": "x"}]}', /not a product record/]] as const) {
    const d = dir();
    writeFileSync(join(d, 'products.json'), content);
    assert.throws(() => new FileProductRegistry(d), (e: unknown) => e instanceof RegistryFileError && why.test(e.message) && /did not start/.test(e.message));
    assert.equal(readFileSync(join(d, 'products.json'), 'utf8'), content);
  }
  const d = dir();
  mkdirSync(join(d, 'products.json'));
  assert.throws(() => new FileProductRegistry(d), RegistryFileError);
});

test('a refused registration is not written', async () => {
  const d = dir();
  const a = new FileProductRegistry(d);
  await a.register(ok);
  await assert.rejects(a.register({ ...ok, name: 'Other' }), /already claimed/);
  assert.equal(JSON.parse(readFileSync(join(d, 'products.json'), 'utf8')).products.length, 1);
});

test('the running portal does not start on an unreadable products file', () => {
  const d = dir();
  writeFileSync(join(d, 'products.json'), '{broken');
  const run = spawnSync(process.execPath, ['src/server.ts'], { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, PORTAL_DATA_DIR: d, PORTAL_PORT: '0' }, encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /registered products file .*products\.json cannot be used: it is not valid JSON/);
  assert.equal(readFileSync(join(d, 'products.json'), 'utf8'), '{broken');
});

test('two products claiming the same repo, a repo listed twice, or an invalid team does not load', () => {
  const rec = (id: string, repos: string[], extra: Record<string, unknown> = {}) => ({ productId: id, name: id, repos, techLead: 'a', pm: 'b', team: [{ id: 'b', role: 'product_owner' }], ...extra });
  for (const [products, why] of [
    [[rec('one', ['o/shared']), rec('two', ['O/Shared'])], /repo O\/Shared is claimed by both one and two/],
    [[rec('one', ['o/one', 'O/One'])], /lists a repo twice/],
    [[rec('one', ['o/one'], { team: 'oops' })], /team of product one in it is not a valid team/],
  ] as const) {
    const d = dir();
    const content = JSON.stringify({ version: 1, products });
    writeFileSync(join(d, 'products.json'), content);
    assert.throws(() => new FileProductRegistry(d), (e: unknown) => e instanceof RegistryFileError && why.test(e.message) && /did not start/.test(e.message));
    assert.equal(readFileSync(join(d, 'products.json'), 'utf8'), content);
  }
});

test('a change that cannot be written is undone, and later changes still save', async () => {
  // products.json replaced by a directory: the rename that replaces it fails, even when tests run as root.
  const { rmSync, mkdirSync } = await import('node:fs');
  const d = dir();
  const a = new FileProductRegistry(d);
  await a.register(ok);
  rmSync(join(d, 'products.json'));
  mkdirSync(join(d, 'products.json'));
  await assert.rejects(a.register({ ...ok, name: 'Second', repos: ['example-org/second'] }));
  await assert.rejects(a.setTeam('pantry-list', [{ id: 'user:pat.po', role: 'product_owner' }, { id: 'user:tl.lee', role: 'tech_lead' }]));
  rmSync(join(d, 'products.json'), { recursive: true });
  assert.deepEqual(await a.listIds(), ['pantry-list']);
  assert.equal((await a.get('pantry-list'))?.team.length, 1);
  assert.equal(await a.productForRepo('example-org/second'), null);
  await a.register({ ...ok, name: 'Third', repos: ['example-org/third'] });
  const b = new FileProductRegistry(d);
  assert.deepEqual(await b.listIds(), ['pantry-list', 'third']);
  assert.equal((await b.get('pantry-list'))?.team.length, 1);
});

test('a duplicate id or a secret-like value in products.json does not load', () => {
  const rec = { productId: 'one', name: 'one', repos: ['o/one'], techLead: 'a', pm: 'b' };
  for (const [products, why] of [
    [[rec, rec], /product id one is listed twice/],
    [[{ ...rec, purpose: 'ghp_' + 'A'.repeat(36) }], /looks like a secret/],
  ] as const) {
    const d = dir();
    writeFileSync(join(d, 'products.json'), JSON.stringify({ version: 1, products }));
    assert.throws(() => new FileProductRegistry(d), (e: unknown) => e instanceof RegistryFileError && why.test(e.message));
  }
});
